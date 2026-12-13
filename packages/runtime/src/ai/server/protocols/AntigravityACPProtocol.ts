import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { RequestError, type PromptResponse, type SessionConfigOption } from '@agentclientprotocol/sdk';
import type { ProtocolEvent, ProtocolMessage, SessionOptions } from './ProtocolInterface';
import { EFFORT_LEVELS, parseEffortLevel, selectSupportedEffortLevel } from '../effortLevels';
import type { AIModel } from '../types';
import { AcpStdioAgentProtocol, type GrokACPProtocolDeps } from './GrokACPProtocol';
import { mapAntigravitySessionUpdate, normalizeAntigravityToolInput, normalizeAntigravityToolName } from './headless/AntigravityRecordMapper';
import { writeAntigravityApprovalHook, writeAntigravityProfileFile } from './headless/antigravityProfileFiles';
import {
  ANTIGRAVITY_HOOK_SOCKET_ENV, AntigravityHookBridge,
  type AntigravityHookVerdict, type AntigravityNativeToolCall,
} from './headless/antigravityHookBridge';
import { recordAntigravityPreparedContext } from '../providers/antigravityContextInspection';

/** A native tool call in host terms, for the project PreToolUse hooks. */
export interface AntigravityPreToolUseRequest {
  nimbalystSessionId?: string;
  workspacePath: string;
  toolName: string;
  toolInput: Record<string, unknown>;
}

export interface AntigravityACPProtocolDeps extends GrokACPProtocolDeps {
  /** The project hooks' denial reason for a native tool call, else null. */
  onPreToolUse?: (request: AntigravityPreToolUseRequest) => Promise<string | null>;
}

export const ANTIGRAVITY_PROVIDER = 'antigravity-acp';
export const ANTIGRAVITY_EXECUTABLE = process.platform === 'win32' ? 'agy.exe' : 'agy';
export const ANTIGRAVITY_INSTALL_PATHS = process.platform === 'win32'
  ? ['AppData/Local/agy/bin/agy.exe']
  : ['.local/bin/agy'];
export const ANTIGRAVITY_INSTALL_MESSAGE =
  'Install the Google Antigravity CLI, then verify it with `agy --version` and `agy acp --help`.';
export const ANTIGRAVITY_AUTH_MESSAGE =
  'Google Antigravity CLI is not signed in. Run `agy acp --login` in a terminal, sign in with Google, then try again.';
const ANTIGRAVITY_KEY_MESSAGE =
  'Google Antigravity CLI rejected the configured Gemini API key. Update it in Settings or clear it to use your Google sign-in.';

const MODEL_PREFIX = `${ANTIGRAVITY_PROVIDER}:`;
export const ANTIGRAVITY_DEFAULT_MODEL = `${MODEL_PREFIX}default`;
const ISOLATED_AGENT = 'nimbalyst-no-default-instructions';
// ACP advertises both built-in slash commands and active skills through
// `available_commands_update`. Built-in commands are a fixed CLI set; every
// other entry (workspace, user, plugin, and built-in skills) is a skill.
export const ANTIGRAVITY_BUILTIN_COMMANDS = new Set([
  'boost',
  'browser',
  'btw',
  'compact',
  'goal',
  'grill-me',
  'learn',
  'plan',
  'run-workflow',
  'schedule',
  'swarm',
  'teamwork',
]);
const BUILTIN_SKILLS = new Set(['agy-customizations', 'antigravity-guide']);
const isNativeSkill = (name: string) =>
  BUILTIN_SKILLS.has(name) || name.includes(':') || !ANTIGRAVITY_BUILTIN_COMMANDS.has(name);
const isCompactionText = (content: string) => /^\/compact(?:\s|$)/.test(content.trim());
// agy 1.5.26 still loads the workspace's AGENTS.md and GEMINI.md under
// `inheritCustomizations: false`; an explicit empty `rules:` list stops that.
function isolatedProfile(name: string, skills: readonly string[], hookPath?: string): string {
  return `---
name: ${name}
description: Nimbalyst session with default instructions disabled
mainAgent: true
subagent: false
inheritMcp: true
inheritCustomizations: false
rules: []
skills: ${JSON.stringify(skills)}
${hookPath ? `hooks: ${JSON.stringify([hookPath])}\n` : ''}---
`;
}

function selectOption(config: SessionConfigOption[], category: 'model' | 'thought_level' | 'mode') {
  return config.find((option) =>
    option.type === 'select' && (option.category === category || option.id === category
      || (category === 'thought_level' && option.id === 'thinking')),
  );
}

function choices(option: SessionConfigOption | undefined) {
  return option?.type === 'select'
    ? option.options.flatMap((item) => 'options' in item ? item.options : [item])
    : [];
}

function effortChoices(config: SessionConfigOption[]) {
  const available = choices(selectOption(config, 'thought_level'));
  return EFFORT_LEVELS.flatMap(({ key }) => {
    const option = available.find(({ value, name }) => [value, name].some((label) => {
      const normalized = label.toLowerCase();
      return normalized === key || (key === 'xhigh' && normalized === 'extra');
    }));
    return option ? [{ key, value: option.value }] : [];
  });
}

function model(id: string, name: string, config: SessionConfigOption[]): AIModel {
  const effortLevels = effortChoices(config).map(({ key }) => key);
  return {
    id: `${MODEL_PREFIX}${id}`,
    name,
    provider: ANTIGRAVITY_PROVIDER,
    ...(effortLevels.length && { effortLevels }),
  };
}

function formatAntigravityError(error: unknown, usesApiKey: boolean): string {
  const message = error instanceof Error ? error.message : String(error);
  if ((error instanceof RequestError && error.code === -32000)
    || /authentication required|not authenticated|not logged in|not signed in|unauthenticated|unauthorized|invalid api key/i.test(message)) {
    return usesApiKey ? ANTIGRAVITY_KEY_MESSAGE : ANTIGRAVITY_AUTH_MESSAGE;
  }
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return ANTIGRAVITY_INSTALL_MESSAGE;
  return message;
}

function readAntigravityUsage({ usage }: PromptResponse): ProtocolEvent['usage'] {
  if (!usage) return undefined;
  // agy reports uncached input separately from both cache counters.
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    cache_read_input_tokens: usage.cachedReadTokens ?? undefined,
    cache_creation_input_tokens: usage.cachedWriteTokens ?? undefined,
  };
}

export class AntigravityACPProtocol extends AcpStdioAgentProtocol {
  private apiKey?: string;
  private useMcpWorker = false;
  private launchedMcpWorker?: boolean;
  private isolatedProfile?: { directory: string; agent: string; content: string };
  private commands: Array<{ name: string; description: string }> = [];
  private readonly pendingHookContext = new Map<string, string[]>();
  private readonly hookBridge?: AntigravityHookBridge;

  constructor(deps?: AntigravityACPProtocolDeps) {
    super({
      platform: ANTIGRAVITY_PROVIDER,
      displayName: 'Google Antigravity CLI',
      command: ANTIGRAVITY_EXECUTABLE,
      args: ['acp'],
      launchFromWorkspace: true,
      resolveLaunch: (command, args) => {
        this.launchedMcpWorker = this.useMcpWorker;
        return { command, args: [
          ...args,
          ...(this.useMcpWorker ? ['--process-per-session'] : []),
          ...(this.isolatedProfile ? ['--gemini-dir', this.isolatedProfile.directory] : []),
          ...(this.isolatedProfile?.agent ? ['--agent', this.isolatedProfile.agent] : []),
        ] };
      },
      supportsAttachments: true,
      supportsSseMcp: false,
      resumeWithoutReplay: true,
      supportsFork: true,
      forkFromStorage: true,
      authentication: () => ({
        methodId: this.apiKey ? 'gemini-api-key' : undefined,
        env: {
          GEMINI_API_KEY: this.apiKey,
          AGY_ADC_AUTH: undefined,
          GOOGLE_APPLICATION_CREDENTIALS: undefined,
          GOOGLE_CLOUD_ACCESS_TOKEN: undefined,
          GOOGLE_OAUTH_ACCESS_TOKEN: undefined,
          GOOGLE_GEMINI_BASE_URL: undefined,
          [ANTIGRAVITY_HOOK_SOCKET_ENV]: this.hookBridge?.start(),
        },
      }),
      formatError: (error) => formatAntigravityError(error, !!this.apiKey),
      onSessionUpdate: (update) => {
        if (update.sessionUpdate === 'available_commands_update') {
          this.commands = update.availableCommands.map(({ name, description }) => ({ name, description }));
        }
      },
      isCompactionPrompt: (message) => isCompactionText(message.content),
      onPromptPrepared: recordAntigravityPreparedContext,
      mapUpdate: mapAntigravitySessionUpdate,
      normalizeToolInput: normalizeAntigravityToolInput,
      normalizeToolName: normalizeAntigravityToolName,
      getUsage: readAntigravityUsage,
      configureSession: async (connection, sessionId, options, initialConfig) => {
        let config = initialConfig;
        const mode = selectOption(config, 'mode');
        // Keep the host's approval callbacks active in normal Nimbalyst sessions.
        const wantedMode = options.permissionMode === 'plan' && choices(mode).some(({ value }) => value === 'plan')
          ? 'plan' : 'default';
        if (mode?.type === 'select') {
          if (mode.currentValue !== wantedMode) {
            ({ configOptions: config } = await connection.setSessionConfigOption({
              sessionId, configId: mode.id, value: wantedMode,
            }));
          }
        } else {
          await connection.setSessionMode({ sessionId, modeId: 'default' });
        }

        const configuredModel = selectOption(config, 'model');
        const wanted = options.model?.startsWith(MODEL_PREFIX)
          ? options.model.slice(MODEL_PREFIX.length)
          : options.model;
        if (wanted && wanted !== 'default') {
          if (configuredModel?.type !== 'select' || !choices(configuredModel).some(({ value }) => value === wanted)) {
            throw new Error(`Google Antigravity CLI did not offer model "${wanted}". Choose a model from the current catalog.`);
          }
          if (configuredModel.currentValue !== wanted) {
            ({ configOptions: config } = await connection.setSessionConfigOption({
              sessionId, configId: configuredModel.id, value: wanted,
            }));
          }
        }
        const effort = selectOption(config, 'thought_level');
        const requestedEffort = options.raw?.effortLevel;
        if (typeof requestedEffort === 'string' && effort?.type === 'select') {
          const levels = effortChoices(config);
          const selected = selectSupportedEffortLevel(parseEffortLevel(requestedEffort), levels.map(({ key }) => key));
          const value = levels.find(({ key }) => key === selected)?.value;
          if (value && value !== effort.currentValue) {
            ({ configOptions: config } = await connection.setSessionConfigOption({ sessionId, configId: effort.id, value }));
          }
        }
        const activeModel = selectOption(config, 'model');
        if (config !== initialConfig) initialConfig.splice(0, initialConfig.length, ...config);
        return activeModel?.type === 'select' ? `${MODEL_PREFIX}${activeModel.currentValue}` : undefined;
      },
    }, deps);
    const onPreToolUse = deps?.onPreToolUse;
    if (onPreToolUse) this.hookBridge = new AntigravityHookBridge(call => this.nativePreToolUse(call, onPreToolUse));
  }

  getSlashCommands(): string[] {
    return this.getSlashCommandDetails().map(({ name }) => name);
  }

  getSlashCommandDetails(): Array<{ name: string; description: string }> {
    const commands = this.commands.filter(({ name }) => !isNativeSkill(name));
    if (!commands.some(({ name }) => name === 'compact')) {
      commands.push({ name: 'compact', description: 'Summarize earlier turns to free context' });
    }
    return commands;
  }

  getSkillDetails(): Array<{ name: string; description: string }> {
    return this.commands.filter(({ name }) => isNativeSkill(name));
  }

  async setIsolatedProfileHome(
    directory?: string,
    workspacePath?: string,
    skills: readonly string[] = [],
    projectHooks = false,
  ): Promise<void> {
    if (!directory) {
      if (this.isolatedProfile) this.destroy();
      this.isolatedProfile = undefined;
      return;
    }
    const profileKey = workspacePath
      ? createHash('sha256').update(JSON.stringify([workspacePath, skills])).digest('hex').slice(0, 20)
      : undefined;
    const agent = profileKey ? `${ISOLATED_AGENT}-${profileKey}` : ISOLATED_AGENT;
    const hookPath = projectHooks ? join(directory, 'nimbalyst-approval-hooks.json') : undefined;
    const content = isolatedProfile(agent, skills, hookPath);
    if (this.isolatedProfile?.directory === directory && this.isolatedProfile.content === content) return;

    // agy also stores resumable sessions under --gemini-dir. This directory
    // belongs to the app profile and must survive a process restart.
    if (hookPath) await writeAntigravityApprovalHook(hookPath);
    await writeAntigravityProfileFile(join(directory, 'agents', `${agent}.md`), content);
    this.destroy();
    this.isolatedProfile = { directory, agent, content };
  }

  setManagedProfileHome(directory: string): void {
    if (this.isolatedProfile?.directory === directory && !this.isolatedProfile.agent) return;
    this.destroy();
    this.isolatedProfile = { directory, agent: '', content: '' };
  }

  setPendingHookContext(sessionId: string, context: string[]): void {
    if (context.length > 0) this.pendingHookContext.set(sessionId, context);
    else this.pendingHookContext.delete(sessionId);
  }

  clearPendingHookContext(sessionId: string): void {
    this.pendingHookContext.delete(sessionId);
  }

  private supportsNativeSystemPrompt(): boolean {
    const meta = this.agentCapabilities?._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | undefined;
    return meta?.antigravity?.systemPrompt?.append === true;
  }

  private supportsSingleProcessHttpMcp(): boolean {
    const mcp = this.agentCapabilities?.mcpCapabilities as { http?: unknown } | undefined;
    const snakeMcp = this.agentCapabilities?.mcp_capabilities as { http?: unknown } | undefined;
    return mcp?.http === true || snakeMcp?.http === true;
  }

  protected override supportsMultimodalAttachmentResources(): boolean {
    const promptCaps = this.agentCapabilities?.promptCapabilities as { audio?: unknown; embeddedContext?: unknown } | undefined;
    return promptCaps?.audio === true && promptCaps?.embeddedContext !== false;
  }

  protected override deliversNativeSystemPrompt(options: SessionOptions): boolean {
    return this.supportsNativeSystemPrompt() && Boolean(options.systemPrompt);
  }

  protected override sessionRequestMeta(options: SessionOptions): Record<string, unknown> | undefined {
    if (!this.deliversNativeSystemPrompt(options)) return undefined;
    return { antigravity: { systemPrompt: { append: options.systemPrompt } } };
  }

  protected override systemPromptResource(options: SessionOptions, sessionId?: string): string | undefined {
    return this.hasDeliveredNativeSystemPrompt(sessionId) ? undefined : options.systemPrompt;
  }

  protected override promptContextResources(message: ProtocolMessage): Array<{ uri: string; text: string }> {
    if (!message.sessionId || isCompactionText(message.content)) return [];
    const context = this.pendingHookContext.get(message.sessionId);
    this.pendingHookContext.delete(message.sessionId);
    if (!context?.length) return [];
    return [{ uri: 'nimbalyst://hook-context', text: context.join('\n\n') }];
  }

  override async createSession(options: SessionOptions) {
    await this.configureLaunch(options);
    return super.createSession(options);
  }

  override async resumeSession(sessionId: string, options: SessionOptions) {
    await this.configureLaunch(options);
    return super.resumeSession(sessionId, options);
  }

  override async forkSession(sessionId: string, options: SessionOptions) {
    await this.configureLaunch(options);
    return super.forkSession(sessionId, options);
  }

  protected override buildPromptBlocks(
    message: ProtocolMessage,
    systemPrompt?: string,
    contextResources: ReadonlyArray<{ uri: string; text: string }> = [],
  ) {
    // agy handles /compact (with optional continuation instructions) as a native command.
    if (isCompactionText(message.content)) {
      return super.buildPromptBlocks({ content: message.content.trim() });
    }
    return super.buildPromptBlocks(message, systemPrompt, contextResources);
  }

  async steerTurn(sessionId: string, message: ProtocolMessage): Promise<'accepted' | 'unavailable'> {
    const turn = this.activeTurnForSession(sessionId);
    if (!turn || message.content.trimStart().startsWith('/')) return 'unavailable';
    const prompt = await this.buildPromptBlocks(message);
    // Preparing attachments may outlive the original turn.
    if (!this.connection || turn !== this.activeTurnForSession(sessionId)) return 'unavailable';
    const response = await this.connection.prompt({ sessionId: turn.sessionId, prompt });
    return response.stopReason === 'end_turn' ? 'accepted' : 'unavailable';
  }

  private async configureLaunch(options: SessionOptions): Promise<void> {
    const needsHttpMcp = Object.values(options.mcpServers ?? {}).some((server) => 'url' in server && server.type !== 'sse');
    if (!needsHttpMcp || this.useMcpWorker) return;
    // agy 1.5.26+ supports HTTP MCP in single-process mode (`mcpCapabilities.http: true`),
    // avoiding a duplicate front+worker process per session. Older binaries still need
    // `--process-per-session`.
    await this.getConnection(await this.resolveWorkspaceCwd(options.workspacePath));
    if (this.supportsSingleProcessHttpMcp()) return;
    this.useMcpWorker = true;
    if (this.launchedMcpWorker === false) this.destroy();
  }

  private async nativePreToolUse(
    call: AntigravityNativeToolCall,
    onPreToolUse: NonNullable<AntigravityACPProtocolDeps['onPreToolUse']>,
  ): Promise<AntigravityHookVerdict> {
    const turn = this.activeTurnForProviderSession(call.conversationId);
    if (!turn) return { decision: 'force_ask' };
    const reason = await onPreToolUse({
      nimbalystSessionId: turn.nimbalystSessionId,
      workspacePath: turn.workspacePath,
      toolName: normalizeAntigravityToolName(call.name, turn.mcpNames, call.args, call.name),
      toolInput: normalizeAntigravityToolInput(call.args),
    });
    return reason ? { decision: 'deny', reason } : { decision: 'force_ask' };
  }

  override destroy(): void {
    super.destroy();
    this.hookBridge?.close();
    this.launchedMcpWorker = undefined;
    this.commands = [];
    this.pendingHookContext.clear();
  }

  setApiKey(apiKey: string | undefined): void {
    const key = apiKey?.trim();
    if (this.apiKey !== key) {
      this.destroy();
      this.apiKey = key;
    }
  }

  async discoverModels(workspacePath: string, discoverEffortLevels = true): Promise<AIModel[]> {
    try {
      const connection = await this.getConnection(workspacePath);
      const session = await connection.newSession({ cwd: workspacePath, mcpServers: [] });
      try {
        const config = session.configOptions ?? [];
        const modelOption = selectOption(config, 'model');
        const available = choices(modelOption);
        if (modelOption?.type !== 'select' || !available.length) {
          throw new Error('Google Antigravity CLI returned no models. Check your account access and update the CLI.');
        }
        const models = [model('default', 'Google Antigravity CLI (default)', discoverEffortLevels ? config : [])];
        for (const { value, name } of available) {
          if (value === 'default') continue;
          const activeConfig = !discoverEffortLevels || value === modelOption.currentValue
            ? config
            : (await connection.setSessionConfigOption({
              sessionId: session.sessionId, configId: modelOption.id, value,
            })).configOptions;
          models.push(model(value, name, discoverEffortLevels ? activeConfig : []));
        }
        return models;
      } finally {
        // Older versions may not implement session/close.
        await connection.closeSession({ sessionId: session.sessionId }).catch(() => undefined);
      }
    } catch (error) {
      throw new Error(formatAntigravityError(error, !!this.apiKey), { cause: error });
    }
  }
}
