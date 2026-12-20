import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { IdleProcessEviction } from './IdleProcessEviction';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_MODELS } from '../../modelConstants';
import {
  MISTRAL_VIBE_EXECUTABLE,
  MISTRAL_VIBE_INSTALL_PATHS,
  MistralVibeACPProtocol,
} from '../protocols/MistralVibeACPProtocol';
import type { AIModel, ChatAttachment, DocumentContext } from '../types';
import { buildUserMessageAddition } from './documentContextUtils';
import {
  HeadlessCliAgentProvider,
  type HeadlessCliAgentDescriptor,
  type HeadlessCliEnvironmentLoaders,
} from './HeadlessCliAgentProvider';

async function removeProbeHome(home: string): Promise<void> {
  const options = { recursive: true, force: true, maxRetries: 2 } as const;
  try {
    await rm(home, options);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;

    // Vibe installs immutable plugin directories even for an allowance probe.
    // Only change permissions on directories in this private, stopped probe.
    const directories = [home];
    while (directories.length) {
      const directory = directories.pop()!;
      await chmod(directory, 0o700);
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) directories.push(join(directory, entry.name));
      }
    }
    await rm(home, options);
  }
}

/**
 * Limits the session's Vibe process to the allowlisted skills: Vibe drops the
 * others from its listing and its skill tool. An empty `enabled_skills` means
 * all skills, so an empty allowlist becomes a pattern no skill name matches.
 * Vibe's own `vibe:*` plugin skills are not covered by `enabled_skills`.
 */
export function vibeSkillEnv(skills: readonly string[]): Record<string, string> {
  return { VIBE_ENABLED_SKILLS: JSON.stringify(skills.length ? skills : ['re:^$']) };
}

export class MistralVibeProvider extends HeadlessCliAgentProvider {
  // Account probes also create a provider. Only a real turn changes usage.
  private static activeTurns = 0;
  private static lastTurnEndedAt = 0;
  private readonly idle = new IdleProcessEviction(() => this.protocol.destroy());

  static hasActivitySince(time: number): boolean {
    return this.activeTurns > 0 || this.lastTurnEndedAt > time;
  }

  override async *sendMessage(...args: Parameters<HeadlessCliAgentProvider['sendMessage']>) {
    MistralVibeProvider.activeTurns++;
    try {
      yield* this.idle.track(super.sendMessage(...args));
    } finally {
      MistralVibeProvider.activeTurns--;
      MistralVibeProvider.lastTurnEndedAt = Date.now();
    }
  }

  override destroy(): void {
    this.idle.dispose();
    super.destroy();
  }
  static readAccountUsage() {
    return this.withIsolatedProtocol((protocol, workspace) => protocol.readAccountUsage(workspace)).catch(() => null);
  }

  private static loaders: HeadlessCliEnvironmentLoaders = {
    mcpConfigLoader: null,
    shellEnvironmentLoader: null,
    enhancedPathLoader: null,
    executablePathLoader: null,
  };

  static configureLoaders(loaders: HeadlessCliEnvironmentLoaders): void {
    this.loaders = loaders;
  }

  static async getModels(workspacePath = process.cwd()): Promise<AIModel[]> {
    const models = await this.withIsolatedProtocol(protocol => protocol.discoverModels(workspacePath));
    if (!models.some(model => model.id !== DEFAULT_MODELS['mistral-vibe'])) {
      throw new Error('Vibe discovery returned no named models');
    }
    return models;
  }

  private static async withIsolatedProtocol<T>(
    read: (protocol: MistralVibeACPProtocol, workspace: string) => Promise<T>,
  ): Promise<T> {
    const provider = new MistralVibeProvider();
    const executable = provider.resolveExecutable();
    if (!executable) throw new Error('Vibe ACP executable not found');
    const env = provider.buildChildEnvironment();
    let probeHome: string | undefined;
    let protocol: MistralVibeACPProtocol | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcess | undefined;
    let closed: Promise<void> | undefined;
    const processGroup = process.platform !== 'win32';
    const spawnProbe = ((command: string, args: string[], options: SpawnOptions) => {
      const process = spawn(command, args, { ...options, detached: processGroup });
      closed = new Promise(resolve => process.once('close', resolve));
      child = process;
      return process;
    }) as typeof spawn;
    try {
      // Vibe persists ACP state. Use a private copy of the signed-in settings
      // so account and model lookups leave the user's settings intact.
      probeHome = await mkdtemp(join(tmpdir(), 'nimbalyst-vibe-probe-'));
      const workspace = join(probeHome, 'workspace');
      await mkdir(workspace);
      const vibeHome = env.VIBE_HOME || join(homedir(), '.vibe');
      for (const file of [
        'config.toml', '.env', 'trusted_folders.toml', 'model_catalog_cache.json',
        'managed_config_cache.json', 'experiment_eval_cache.json', 'experiment_held_eval_cache.json',
      ]) {
        try {
          await copyFile(join(vibeHome, file), join(probeHome, file));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      protocol = new MistralVibeACPProtocol({
        command: executable,
        initialCwd: workspace,
        env: { ...env, VIBE_HOME: probeHome },
        spawnProcess: spawnProbe,
      });
      return await Promise.race([
        read(protocol, workspace),
        new Promise<T>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Vibe ACP probe timed out after 8 seconds')), 8_000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      if (child) {
        child.stdin?.end();
        await Promise.race([closed, delay(250, undefined, { ref: false })]);
      }
      // Vibe's background worker inherits the probe process group. Stopping
      // only ACP lets that worker recreate its log tree after probe cleanup.
      if (processGroup && child?.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            console.warn('[Vibe] Unable to stop isolated probe process group', error);
          }
        }
      }
      protocol?.destroy();
      await closed;
      if (probeHome) {
        await removeProbeHome(probeHome).catch(error => {
          console.warn('[Vibe] Unable to remove isolated probe directory', error);
        });
      }
    }
  }

  protected readonly descriptor: HeadlessCliAgentDescriptor = {
    providerName: 'mistral-vibe',
    displayName: 'Mistral Vibe',
    description: 'Mistral Vibe coding agent over the Agent Client Protocol',
    executableName: MISTRAL_VIBE_EXECUTABLE,
    homeRelativeInstallPaths: MISTRAL_VIBE_INSTALL_PATHS,
    notInstalledMessage: 'Mistral Vibe is not installed. Install the Vibe CLI, then run `vibe --setup` to sign in.',
    notLoggedInMessage: 'Mistral Vibe is not signed in. Run `vibe --setup` and sign in with your Mistral account.',
    permissionModeMessage: 'Mistral Vibe could not request workspace permission.',
    supportsToolPermissions: true,
    streamedAssistantText: true,
  };

  private nativeWaitListener?: (sessionId: string) => void;

  protected readonly protocol = new MistralVibeACPProtocol({
    onPermissionRequest: (request) => this.handleProtocolPermissionRequest(request),
    onNativeWait: (sessionId) => this.nativeWaitListener?.(sessionId),
  });

  setNativeWaitListener(listener: (sessionId: string) => void): void {
    this.nativeWaitListener = listener;
  }

  hasNativeWait(sessionId: string): boolean {
    return this.protocol.hasNativeWait(sessionId);
  }

  constructor() {
    super(MistralVibeProvider.loaders, 'http');
  }

  protected getLoaders(): HeadlessCliEnvironmentLoaders {
    return MistralVibeProvider.loaders;
  }

  protected async configureProtocol(executablePath: string, env: Record<string, string> | null, sessionId?: string): Promise<void> {
    const { skipDefaultInstructions, skillAllowlist } = await this.sessionDirectives.selection(sessionId);
    this.protocol.setSkipDefaultInstructions(skipDefaultInstructions);
    this.protocol.setExecutablePath(executablePath);
    this.protocol.setProcessEnv(skillAllowlist ? { ...env, ...vibeSkillEnv(skillAllowlist) } : env);
  }

  async steerTurn(sessionId: string, messageId: string, message: string, documentContext?: DocumentContext, attachments?: ChatAttachment[], waitingOnly = false) {
    const { messageWithContext } = buildUserMessageAddition(message, documentContext);
    const result = await this.protocol.steerTurn(sessionId, messageId, { content: messageWithContext, attachments }, waitingOnly);
    if (result === 'accepted') {
      await this.logAgentMessage(sessionId, this.getProviderName(), 'input', messageWithContext, {
        ...this.withPromptProvenanceMetadata(documentContext),
        mode: documentContext?.mode,
      }, undefined, messageId);
    }
    return result;
  }

  async compactSession(
    sessionId: string,
    options?: { workspacePath?: string; permissionsPath?: string; providerSessionId?: string },
  ): Promise<void> {
    const workspacePath = options?.workspacePath;
    const providerSessionId = this.sessions.getSessionId(sessionId) || options?.providerSessionId;
    if (!workspacePath || !providerSessionId) {
      throw new Error('Cannot compact before Mistral Vibe has started a session.');
    }
    if (this.abortController) throw new Error('Wait for the active Mistral Vibe turn to finish before compacting.');

    const permission = this.requestTurnPermission(workspacePath, options.permissionsPath);
    if (permission.decision !== 'allow') throw new Error(permission.reason ?? 'Workspace permission denied.');

    await this.configureProtocol(this.resolveExecutable() ?? MISTRAL_VIBE_EXECUTABLE, this.buildChildEnvironment(), sessionId);
    const abortController = new AbortController();
    this.abortController = abortController;
    try {
      const mcpServers = await this.mcpConfigService.getMcpServersConfig({
        sessionId,
        workspacePath: options.permissionsPath ?? workspacePath,
        profile: 'standard',
        allowlist: (await this.sessionDirectives.selection(sessionId)).mcpServers,
      });
      const session = await this.protocol.resumeSession(providerSessionId, {
        workspacePath,
        mcpServers,
        raw: { permissionsPath: options.permissionsPath },
      });
      let compacted = false;
      for await (const event of this.protocol.sendMessage(session, {
        content: '/compact',
        sessionId,
        abortSignal: abortController.signal,
      })) {
        if (event.type === 'error') throw new Error(event.error ?? 'Mistral Vibe compaction failed.');
        if (event.metadata?.contextCompacted === true) compacted = true;
      }
      if (!compacted) throw new Error('Mistral Vibe did not confirm compaction.');
    } finally {
      if (this.abortController === abortController) this.abortController = null;
    }
  }

  protected getDefaultModelId(): string {
    return DEFAULT_MODELS['mistral-vibe'];
  }
}
