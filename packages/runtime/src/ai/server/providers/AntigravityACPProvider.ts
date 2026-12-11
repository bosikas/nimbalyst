import { execFile } from 'node:child_process';
import { IdleProcessEviction } from './IdleProcessEviction';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  ANTIGRAVITY_AUTH_MESSAGE,
  ANTIGRAVITY_DEFAULT_MODEL,
  ANTIGRAVITY_EXECUTABLE,
  ANTIGRAVITY_INSTALL_MESSAGE,
  ANTIGRAVITY_INSTALL_PATHS,
  ANTIGRAVITY_PROVIDER,
  AntigravityACPProtocol,
} from '../protocols/AntigravityACPProtocol';
import { buildUserMessageAddition } from './documentContextUtils';
import type { AIModel, ChatAttachment, DocumentContext } from '../types';
import type { AcpFormElicitationHandler } from '../protocols/GrokACPProtocol';
import {
  HeadlessCliAgentProvider,
  type HeadlessCliAgentDescriptor,
  type HeadlessCliEnvironmentLoaders,
} from './HeadlessCliAgentProvider';
import { hasProjectHooks } from './antigravityProjectHooks';
import type { MCPServerConfig } from '../protocols/ProtocolInterface';
import { prepareAntigravityManagedHome } from '../protocols/headless/antigravityProfileFiles';
import { readAntigravityClaudeAgents, writeAntigravityClaudeAgents } from '../protocols/headless/antigravityClaudeAgents';

type AntigravityLoaders = HeadlessCliEnvironmentLoaders & {
  isolatedProfileHome?: string;
  skillDirectoriesLoader?: (workspacePath: string, allowlist?: readonly string[]) => Promise<string[]>;
};

const execFileAsync = promisify(execFile);

export interface AntigravityPluginRoot {
  name: string;
  path: string;
}

export class AntigravityACPProvider extends HeadlessCliAgentProvider {
  private readonly idle = new IdleProcessEviction(() => this.protocol.destroy());

  override sendMessage(...args: Parameters<HeadlessCliAgentProvider['sendMessage']>) {
    return this.idle.track(super.sendMessage(...args));
  }

  override destroy(): void {
    this.idle.dispose();
    super.destroy();
  }

  private managedProfile?: Promise<string | undefined>;
  private static formElicitationHandler?: AcpFormElicitationHandler;
  private static loaders: AntigravityLoaders = {
    mcpConfigLoader: null,
    shellEnvironmentLoader: null,
    enhancedPathLoader: null,
    executablePathLoader: null,
  };

  static configureLoaders(loaders: AntigravityLoaders): void {
    this.loaders = loaders;
  }

  static setFormElicitationHandler(handler: AcpFormElicitationHandler): void {
    this.formElicitationHandler = handler;
  }

  static async getModels(apiKey?: string, workspacePath = process.cwd()): Promise<AIModel[]> {
    const provider = new AntigravityACPProvider();
    const executable = provider.resolveExecutable();
    if (!executable) throw new Error(ANTIGRAVITY_INSTALL_MESSAGE);

    provider.protocol.setApiKey(apiKey);
    provider.protocol.setExecutablePath(executable);
    provider.protocol.setProcessEnv(provider.buildChildEnvironment());
    try {
      return await provider.protocol.discoverModels(workspacePath);
    } finally {
      provider.protocol.destroy();
    }
  }

  static async checkSetup(apiKey?: string, workspacePath?: string): Promise<void> {
    await this.getModels(apiKey, workspacePath);
  }

  static async getEnabledPluginRoots(): Promise<AntigravityPluginRoot[]> {
    const provider = new AntigravityACPProvider();
    const executable = provider.resolveExecutable();
    if (!executable) return [];
    try {
      const { stdout } = await execFileAsync(executable, ['plugin', 'list', '--json'], {
        cwd: homedir(), env: provider.buildChildEnvironment(), timeout: 2_500, maxBuffer: 1024 * 1024,
      });
      const plugins: unknown = JSON.parse(stdout);
      if (!Array.isArray(plugins)) return [];
      return plugins.flatMap((plugin: { enabled?: unknown; name?: unknown; path?: unknown } | null) =>
        plugin?.enabled === true && typeof plugin.name === 'string'
          && typeof plugin.path === 'string' && isAbsolute(plugin.path)
          ? [{ name: plugin.name, path: plugin.path }]
          : []);
    } catch {
      // Older versions may lack the JSON catalog. Workspace skills still load.
      return [];
    }
  }

  static async probeSubscription(executable: string, enhancedPath?: string, timeoutMs = 5_000): Promise<boolean> {
    const protocol = new AntigravityACPProtocol();
    protocol.setExecutablePath(executable);
    if (enhancedPath) protocol.setProcessEnv({ PATH: enhancedPath });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        protocol.discoverModels(homedir(), false).then(() => true, () => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
      protocol.destroy();
    }
  }

  protected readonly descriptor: HeadlessCliAgentDescriptor = {
    providerName: ANTIGRAVITY_PROVIDER,
    displayName: 'Google Antigravity CLI',
    description: 'Google Antigravity CLI over ACP with Google account sign-in',
    executableName: ANTIGRAVITY_EXECUTABLE,
    homeRelativeInstallPaths: ANTIGRAVITY_INSTALL_PATHS,
    notInstalledMessage: ANTIGRAVITY_INSTALL_MESSAGE,
    notLoggedInMessage: ANTIGRAVITY_AUTH_MESSAGE,
    permissionModeMessage: 'Google Antigravity CLI could not request workspace permission.',
    supportsToolPermissions: true,
    supportsNativeBranch: true,
    streamedAssistantText: true,
    // Keep Nimbalyst's .claude/settings.json policies active, including in
    // sessions that skip inherited Antigravity customizations.
    runsProjectHooks: true,
  };

  protected readonly protocol = new AntigravityACPProtocol({
    onPermissionRequest: (request) => this.handleProtocolPermissionRequest(request),
    onPreToolUse: (request) => this.projectPreToolUseDenial(request),
    onFormElicitation: AntigravityACPProvider.formElicitationHandler,
  });

  constructor() {
    super(AntigravityACPProvider.loaders, 'http');
  }

  async steerTurn(sessionId: string, messageId: string, message: string, documentContext?: DocumentContext, attachments?: ChatAttachment[]) {
    const { messageWithContext } = buildUserMessageAddition(message, documentContext);
    const result = await this.protocol.steerTurn(sessionId, { content: messageWithContext, attachments });
    if (result === 'accepted') {
      await this.logAgentMessage(sessionId, this.getProviderName(), 'input', messageWithContext, {
        ...this.withPromptProvenanceMetadata(documentContext),
        mode: documentContext?.mode,
      }, undefined, messageId);
    }
    return result;
  }

  protected getLoaders(): HeadlessCliEnvironmentLoaders {
    return AntigravityACPProvider.loaders;
  }

  // Antigravity CLI loads all MCP servers eagerly into a fixed schema budget and
  // evicts the largest tools first (spawn_session, AskUserQuestion, ctx_execute)
  // with no lazy loader. Drop deferred-only servers unless explicitly allowlisted
  // and request the lean host/core tool subsets so core orchestration stays loaded.
  protected override filterMcpServers(
    mcpServers: Record<string, MCPServerConfig>,
    hasAllowlist: boolean,
  ): Record<string, MCPServerConfig> {
    const out: Record<string, MCPServerConfig> = {};
    for (const [name, cfg] of Object.entries(mcpServers)) {
      if (
        !hasAllowlist &&
        (name === 'nimbalyst-trackers' ||
          name === 'nimbalyst-situational' ||
          name === 'nimbalyst-sessionarchive')
      ) {
        continue;
      }
      if (name === 'nimbalyst-host' && cfg.url) {
        const sep = cfg.url.includes('?') ? '&' : '?';
        const extras = [
          !cfg.url.includes('hostExcludeSettings=1') && 'hostExcludeSettings=1',
          !cfg.url.includes('hostLean=1') && 'hostLean=1',
        ].filter(Boolean);
        out[name] = extras.length ? { ...cfg, url: `${cfg.url}${sep}${extras.join('&')}` } : cfg;
        continue;
      }
      if (name === 'nimbalyst' && cfg.url && !cfg.url.includes('coreLean=1')) {
        const sep = cfg.url.includes('?') ? '&' : '?';
        out[name] = { ...cfg, url: `${cfg.url}${sep}coreLean=1` };
        continue;
      }
      out[name] = cfg;
    }
    return out;
  }

  protected async configureProtocol(
    executablePath: string,
    env: Record<string, string> | null,
    sessionId?: string,
    workspacePath?: string,
    mcpServers: Record<string, MCPServerConfig> = {},
  ): Promise<void> {
    const { skipDefaultInstructions, skillAllowlist, mcpServers: allowedMcp } = await this.sessionDirectives.selection(sessionId);
    const loaders = AntigravityACPProvider.loaders;
    const profileHome = loaders.isolatedProfileHome ?? join(homedir(), '.nimbalyst', 'antigravity-acp');
    const projectHooks = !!(sessionId && workspacePath && await hasProjectHooks(workspacePath, 'PreToolUse'));
    const skills = skipDefaultInstructions && workspacePath
      ? await loaders.skillDirectoriesLoader?.(workspacePath, skillAllowlist)
      : undefined;
    if (skipDefaultInstructions) {
      await this.protocol.setIsolatedProfileHome(profileHome, workspacePath, skills, projectHooks);
    } else if (sessionId && workspacePath) {
      this.managedProfile ??= this.prepareStandardProfile(
        profileHome, sessionId, workspacePath, projectHooks, mcpServers, allowedMcp !== undefined,
      ).catch(error => {
        this.managedProfile = undefined;
        throw error;
      });
      const managed = await this.managedProfile;
      if (managed) this.protocol.setManagedProfileHome(managed);
    } else {
      await this.protocol.setIsolatedProfileHome();
    }
    this.protocol.setExecutablePath(executablePath);
    this.protocol.setProcessEnv(env);
    this.protocol.setApiKey(this.config?.apiKey);
  }

  private async prepareStandardProfile(
    base: string,
    sessionId: string,
    workspacePath: string,
    projectHooks: boolean,
    mcpServers: Record<string, MCPServerConfig>,
    scoped: boolean,
  ): Promise<string | undefined> {
    const userHome = homedir();
    const profiles = await readAntigravityClaudeAgents(workspacePath, userHome);
    if (!projectHooks && !profiles.length && !scoped) return undefined;
    const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 20);
    const home = join(base, 'standard', key);
    const hook = await prepareAntigravityManagedHome(join(userHome, '.gemini'), home, projectHooks, !!profiles.length, scoped);
    if (profiles.length) {
      const loader = AntigravityACPProvider.loaders.skillDirectoriesLoader;
      await writeAntigravityClaudeAgents(
        join(home, 'config', 'agents'), profiles, mcpServers, scoped, hook,
        loader ? (names) => loader(workspacePath, names) : undefined,
      );
    }
    return home;
  }

  protected getDefaultModelId(): string {
    return ANTIGRAVITY_DEFAULT_MODEL;
  }

  getSlashCommands(): string[] {
    return this.protocol.getSlashCommands();
  }

  getSlashCommandDetails(): Array<{ name: string; description: string }> {
    return this.protocol.getSlashCommandDetails();
  }

  getSkills(): string[] {
    return this.getSkillDetails().map(({ name }) => name);
  }

  getSkillDetails(): Array<{ name: string; description: string }> {
    return this.protocol.getSkillDetails();
  }

  protected override isNativeSlashCommand(message: string): boolean {
    const command = message.trim().match(/^\/([\w:.-]+)(?:\s|$)/)?.[1];
    return command !== undefined && (this.getSlashCommands().includes(command) || this.getSkills().includes(command));
  }
}
