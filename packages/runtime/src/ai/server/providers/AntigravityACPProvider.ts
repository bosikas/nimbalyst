import { execFile, execFileSync } from 'node:child_process';
import { IdleProcessEviction } from './IdleProcessEviction';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  ANTIGRAVITY_AUTH_MESSAGE,
  ANTIGRAVITY_BUILTIN_COMMANDS,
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
import {
  prepareAntigravityManagedHome,
  type AntigravityManagedSkillsConfig,
} from '../protocols/headless/antigravityProfileFiles';
import { readAntigravityClaudeAgents, writeAntigravityClaudeAgents } from '../protocols/headless/antigravityClaudeAgents';

export interface AntigravitySkillSelection extends AntigravityManagedSkillsConfig {
  /** All selected skill directories (for isolated profiles and subagents). */
  directories: string[];
  /** Selected skill names (so Turn-1 slash command matching works before ACP advertises them). */
  names: string[];
}

type AntigravityLoaders = HeadlessCliEnvironmentLoaders & {
  isolatedProfileHome?: string;
  skillDirectoriesLoader?: (workspacePath: string, allowlist?: readonly string[]) => Promise<string[]>;
  skillSelectionLoader?: (workspacePath: string, allowlist?: readonly string[]) => Promise<AntigravitySkillSelection>;
};

const execFileAsync = promisify(execFile);
const lazyMcpVersionCache = new Map<string, boolean>();

/** True when `version` is `>= 1.5.26` (the release that enabled lazy MCP tool loading in `agy acp`). */
export function isAntigravityLazyMcpVersion(version: string | undefined): boolean {
  const match = version?.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 26)));
}

function executableSupportsLazyMcp(executablePath: string | undefined, env?: Record<string, string> | null): boolean {
  if (!executablePath) return false;
  const cached = lazyMcpVersionCache.get(executablePath);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    const out = execFileSync(executablePath, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
      env: env ?? undefined,
    });
    supported = isAntigravityLazyMcpVersion(out.trim());
  } catch {
    supported = false;
  }
  lazyMcpVersionCache.set(executablePath, supported);
  return supported;
}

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
  private discoveredSkillNames = new Set<string>();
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
    // agy discovers and loads skills natively (via .agents/skills, managed
    // config/skills.json, and agent frontmatter skills:).
    hasNativeSkillLoader: true,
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

  protected override setTurnHookContext(sessionId: string, context: string[]): boolean {
    this.protocol.setPendingHookContext(sessionId, context);
    return true;
  }

  protected override clearTurnHookContext(sessionId: string): void {
    this.protocol.clearPendingHookContext(sessionId);
  }

  // agy < 1.5.26 loads all MCP servers eagerly into a fixed schema budget and
  // evicts the largest tools first (spawn_session, AskUserQuestion, ctx_execute).
  // agy >= 1.5.26 loads client MCP tools lazily via call_mcp_tool by default
  // (honoring per-tool `_meta['antigravity/alwaysLoad']`), so trimming is only
  // needed on older binaries.
  protected override filterMcpServers(
    mcpServers: Record<string, MCPServerConfig>,
    hasAllowlist: boolean,
    executablePath?: string,
  ): Record<string, MCPServerConfig> {
    if (executableSupportsLazyMcp(executablePath, this.buildChildEnvironment())) {
      return mcpServers;
    }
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

  private async loadSkillSelection(
    workspacePath: string | undefined,
    allowlist: readonly string[] | undefined,
  ): Promise<AntigravitySkillSelection | undefined> {
    if (!workspacePath) return undefined;
    const loaders = AntigravityACPProvider.loaders;
    if (loaders.skillSelectionLoader) {
      const selection = await loaders.skillSelectionLoader(workspacePath, allowlist);
      this.discoveredSkillNames = new Set(selection.names);
      return selection;
    }
    if (loaders.skillDirectoriesLoader) {
      const directories = await loaders.skillDirectoriesLoader(workspacePath, allowlist);
      return {
        directories,
        extraDirectories: [],
        excludedNames: [],
        restricted: allowlist !== undefined,
        names: [],
      };
    }
    return undefined;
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
    const selection = await this.loadSkillSelection(workspacePath, skillAllowlist);
    if (skipDefaultInstructions) {
      await this.protocol.setIsolatedProfileHome(profileHome, workspacePath, selection?.directories ?? [], projectHooks);
    } else if (sessionId && workspacePath) {
      const skillsConfig: AntigravityManagedSkillsConfig | undefined = selection && (selection.restricted || selection.extraDirectories.length > 0)
        ? {
            extraDirectories: selection.extraDirectories,
            excludedNames: selection.excludedNames,
            restricted: selection.restricted,
          }
        : undefined;
      this.managedProfile ??= this.prepareStandardProfile(
        profileHome, sessionId, workspacePath, projectHooks, mcpServers, allowedMcp !== undefined, skillsConfig,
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
    skills?: AntigravityManagedSkillsConfig,
  ): Promise<string | undefined> {
    const userHome = homedir();
    const profiles = await readAntigravityClaudeAgents(workspacePath, userHome);
    const manageSkills = Boolean(skills && (skills.restricted || skills.extraDirectories.length > 0));
    if (!projectHooks && !profiles.length && !scoped && !manageSkills) return undefined;
    const key = createHash('sha256').update(sessionId).digest('hex').slice(0, 20);
    const home = join(base, 'standard', key);
    const hook = await prepareAntigravityManagedHome(
      join(userHome, '.gemini'), home, projectHooks, !!profiles.length, scoped, skills,
    );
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

  protected override async isNativeSlashCommand(
    message: string,
    workspacePath?: string,
    sessionId?: string,
  ): Promise<boolean> {
    const command = message.trim().match(/^\/([\w:.-]+)(?:\s|$)/)?.[1];
    if (command === undefined) return false;
    if (
      ANTIGRAVITY_BUILTIN_COMMANDS.has(command)
      || this.getSlashCommands().includes(command)
      || this.getSkills().includes(command)
      || this.discoveredSkillNames.has(command)
    ) {
      return true;
    }
    if (workspacePath && this.discoveredSkillNames.size === 0 && AntigravityACPProvider.loaders.skillSelectionLoader) {
      const { skillAllowlist } = await this.sessionDirectives.selection(sessionId);
      const selection = await this.loadSkillSelection(workspacePath, skillAllowlist);
      return selection?.names.includes(command) ?? false;
    }
    return false;
  }
}
