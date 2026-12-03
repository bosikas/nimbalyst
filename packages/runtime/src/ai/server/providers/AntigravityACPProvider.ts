import { execFile } from 'node:child_process';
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
import type { AIModel } from '../types';
import type { AcpFormElicitationHandler } from '../protocols/GrokACPProtocol';
import {
  HeadlessCliAgentProvider,
  type HeadlessCliAgentDescriptor,
  type HeadlessCliEnvironmentLoaders,
} from './HeadlessCliAgentProvider';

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
    onFormElicitation: AntigravityACPProvider.formElicitationHandler,
  });

  constructor() {
    super(AntigravityACPProvider.loaders, 'http');
  }

  protected getLoaders(): HeadlessCliEnvironmentLoaders {
    return AntigravityACPProvider.loaders;
  }

  protected async configureProtocol(executablePath: string, env: Record<string, string> | null, sessionId?: string, workspacePath?: string): Promise<void> {
    const { skipDefaultInstructions, skillAllowlist } = await this.sessionDirectives.selection(sessionId);
    const loaders = AntigravityACPProvider.loaders;
    const profileHome = loaders.isolatedProfileHome ?? join(homedir(), '.nimbalyst', 'antigravity-acp');
    const skills = skipDefaultInstructions && workspacePath
      ? await loaders.skillDirectoriesLoader?.(workspacePath, skillAllowlist)
      : undefined;
    await this.protocol.setIsolatedProfileHome(skipDefaultInstructions ? profileHome : undefined, workspacePath, skills);
    this.protocol.setExecutablePath(executablePath);
    this.protocol.setProcessEnv(env);
    this.protocol.setApiKey(this.config?.apiKey);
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
