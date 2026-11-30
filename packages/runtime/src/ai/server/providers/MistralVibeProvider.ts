import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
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

export class MistralVibeProvider extends HeadlessCliAgentProvider {
  static readAccountUsage() {
    return this.withIsolatedProtocol(null, (protocol, workspace) => protocol.readAccountUsage(workspace));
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
    const fallback: AIModel[] = [{
      id: DEFAULT_MODELS['mistral-vibe'],
      name: 'Mistral Vibe (CLI default)',
      provider: 'mistral-vibe',
    }];
    return this.withIsolatedProtocol(fallback, (protocol) => protocol.discoverModels(workspacePath));
  }

  private static async withIsolatedProtocol<T>(
    fallback: T,
    read: (protocol: MistralVibeACPProtocol, workspace: string) => Promise<T>,
  ): Promise<T> {
    const provider = new MistralVibeProvider();
    const executable = provider.resolveExecutable();
    if (!executable) return fallback;
    const env = provider.buildChildEnvironment();
    let probeHome: string | undefined;
    let protocol: MistralVibeACPProtocol | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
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
      protocol = new MistralVibeACPProtocol({ command: executable, initialCwd: workspace, env: { ...env, VIBE_HOME: probeHome } });
      return await Promise.race([
        read(protocol, workspace),
        new Promise<T>((resolve) => {
          timeout = setTimeout(() => resolve(fallback), 8_000);
        }),
      ]);
    } catch {
      return fallback;
    } finally {
      clearTimeout(timeout);
      protocol?.destroy();
      if (probeHome) await rm(probeHome, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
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
    const { skipDefaultInstructions } = await this.sessionDirectives.selection(sessionId);
    this.protocol.setSkipDefaultInstructions(skipDefaultInstructions);
    this.protocol.setExecutablePath(executablePath);
    this.protocol.setProcessEnv(env);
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
