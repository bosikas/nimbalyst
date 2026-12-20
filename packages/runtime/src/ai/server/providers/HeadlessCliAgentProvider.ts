/**
 * Shared provider body for structured CLI agents (Grok ACP and Cursor's
 * per-turn NDJSON transport).
 *
 * The two providers differ only in their executable name, install
 * instructions, protocol adapter and system-prompt tool vocabulary. Everything
 * below — workspace preconditions, turn-level permission gating, raw-event
 * persistence, transcript adaptation, abort handling — is identical, and was
 * identical in `CopilotCLIProvider` before it too. Two more 600-line copies is
 * the shape that rots; a subclass hook per genuine difference is not.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BaseAgentProvider } from './BaseAgentProvider';
import { scrubProviderApiKeys } from '../providerApiKeyScrub';
import { buildUserMessageAddition } from './documentContextUtils';
import { describeUnusableWorkspacePath } from './workspacePreconditions';
import { buildClaudeCodeSystemPrompt } from '../../prompt';
import { readSessionPolicy } from '../../sessionPolicy';
import { AISessionsRepository } from '../../../storage/repositories/AISessionsRepository';
import { buildCompactAgentSystemPrompt } from './compactAgentSystemPrompt';
import type {
  ProviderConfig,
  DocumentContext,
  StreamChunk,
  AIProviderType,
  ChatAttachment,
} from '../types';
import type { AgentProtocol, ProtocolEvent, SessionOptions, ToolResult } from '../protocols/ProtocolInterface';
import { AgentTurnInterruptedError } from '../protocols/ProtocolInterface';
import type { FileChangeFidelity } from '../providerFileTracking';
import { McpConfigService } from '../services/McpConfigService';
import {
  getMcpConfigService,
  isInternalMcpServerEnabled,
  areTrackerToolsEnabled,
  resolveTrackersWorkspacePath,
} from '../services/mcpServerConfig';
import type { MCPServerConfig } from '../../../types/MCPServerConfig';
import { safeJSONSerialize } from '../../../utils/serialization';
import { AgentProtocolTranscriptAdapter } from './agentProtocol/AgentProtocolTranscriptAdapter';
import { TranscriptMigrationRepository } from '../../../storage/repositories/TranscriptMigrationRepository';

/** Loaders the Electron main process injects once at startup. */
import type { GrokACPPermissionDecision, GrokACPPermissionRequest } from '../protocols/GrokACPProtocol';
import { isRoutineCoreTool } from '../permissions/permissionPromptPolicy';
import { generateToolPattern } from '../permissions/toolPermissionHelpers';
import { handleToolPermissionFallback } from './claudeCode/toolAuthorization';
import {
  runProjectHooks,
  stopHookReasons,
  userPromptSubmit,
  withHookContext,
  workspaceSkillIndex,
  type TurnToolCall,
} from './antigravityProjectHooks';

/** How long a native hook clearance waits for the same call's ACP approval request. */
const HOOK_CLEARANCE_MS = 2 * 60 * 1000;

export interface HeadlessCliEnvironmentLoaders {
  mcpConfigLoader: ((workspacePath?: string) => Promise<Record<string, MCPServerConfig>>) | null;
  shellEnvironmentLoader: (() => Record<string, string> | null) | null;
  enhancedPathLoader: (() => string) | null;
  executablePathLoader: (() => string | null) | null;
}

/** Merge the login shell and enhanced PATH, then scrub credentials for turns and model discovery. */
export function buildHeadlessChildEnvironment(loaders: HeadlessCliEnvironmentLoaders): Record<string, string> {
  let shellEnv: Record<string, string> | null = null;
  let enhancedPath: string | null = null;
  try {
    shellEnv = loaders.shellEnvironmentLoader?.() ?? null;
  } catch {
    // Continue without shell env rather than failing the turn.
  }
  try {
    enhancedPath = loaders.enhancedPathLoader?.() ?? null;
  } catch {
    // Continue without enhanced PATH.
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (shellEnv) Object.assign(env, shellEnv);
  if (enhancedPath) env.PATH = enhancedPath;
  return scrubProviderApiKeys(env);
}

export interface HeadlessCliAgentDescriptor {
  providerName: AIProviderType;
  displayName: string;
  description: string;
  /** Binary name as it appears on PATH. */
  executableName: string;
  /** Home-relative locations the vendor installer uses, in preference order. */
  homeRelativeInstallPaths: readonly string[];
  /** Shown when the binary cannot be found. */
  notInstalledMessage: string;
  /** Shown when the CLI reports it is not authenticated. */
  notLoggedInMessage: string;
  /**
   * Message shown when this transport cannot pause for per-tool approval and
   * the current workspace mode does not authorize the whole turn.
   */
  permissionModeMessage: string;
  /** Whether this transport can pause and round-trip per-tool approval. */
  supportsToolPermissions?: boolean;
  /** Branched sessions can preserve the provider's native conversation history. */
  supportsNativeBranch?: boolean;
  /** Project assistant text from native chunks in their original order. */
  streamedAssistantText?: boolean;
  /**
   * The CLI reads no project hook file, so Nimbalyst runs the workspace's
   * `.claude/settings.json` hooks around it:
   * SessionStart and UserPromptSubmit before the prompt, PreToolUse on each
   * permission request, PostToolUse on each tool result, Stop at turn end.
   */
  runsProjectHooks?: boolean;
  /**
   * The CLI discovers and loads skills natively (into its system prompt with
   * progressive disclosure and slash commands), so Nimbalyst must not inject a
   * raw workspace skill list into the first user prompt.
   */
  hasNativeSkillLoader?: boolean;
}

type ProtocolUsage = NonNullable<ProtocolEvent['usage']>;

function accumulateUsage(
  total: ProtocolUsage | undefined,
  next: ProtocolUsage | undefined,
): ProtocolUsage | undefined {
  if (!next) return total;
  if (!total) return { ...next };
  const cacheRead = total.cache_read_input_tokens !== undefined || next.cache_read_input_tokens !== undefined
    ? (total.cache_read_input_tokens ?? 0) + (next.cache_read_input_tokens ?? 0)
    : undefined;
  const cacheCreation = total.cache_creation_input_tokens !== undefined || next.cache_creation_input_tokens !== undefined
    ? (total.cache_creation_input_tokens ?? 0) + (next.cache_creation_input_tokens ?? 0)
    : undefined;
  return {
    input_tokens: total.input_tokens + next.input_tokens,
    output_tokens: total.output_tokens + next.output_tokens,
    total_tokens: total.total_tokens + next.total_tokens,
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cache_creation_input_tokens: cacheCreation } : {}),
  };
}

export abstract class HeadlessCliAgentProvider extends BaseAgentProvider {
  /** Sessions whose SessionStart hooks ran in this process. */
  private readonly hookStartedSessions = new Set<string>();
  /** Tool calls whose PostToolUse hooks ran, scoped to each turn's call map. */
  private readonly hookPostedCalls = new WeakMap<Map<string, TurnToolCall>, Set<string>>();
  /** Calls the native PreToolUse hook already cleared, by call key, with the time cleared. */
  private readonly hookClearedCalls = new Map<string, number>();
  protected readonly mcpConfigService: McpConfigService;

  private _initData: {
    model: string;
    mcpServerCount: number;
    isResumedSession: boolean;
  } | null = null;

  protected abstract readonly descriptor: HeadlessCliAgentDescriptor;
  protected abstract readonly protocol: AgentProtocol;

  /** Per-subclass static loader bundle, injected from the Electron main process. */
  protected abstract getLoaders(): HeadlessCliEnvironmentLoaders;

  /**
   * Declared file-change fidelity, when the subclass reports one. Drives both
   * the watcher's attribution mode and whether edit snapshots are emitted.
   */
  getFileChangeFidelity?(): FileChangeFidelity;

  protected filterMcpServers(
    mcpServers: Record<string, MCPServerConfig>,
    _hasAllowlist: boolean,
    _executablePath?: string,
  ): Record<string, MCPServerConfig> {
    return mcpServers;
  }

  /**
   * Deliver SessionStart / UserPromptSubmit hook context out-of-band (e.g. as
   * an ACP resource block) instead of prepending it to the user's text message.
   * Returning false falls back to prepending to the prompt string.
   */
  protected setTurnHookContext(_sessionId: string, _context: string[]): boolean {
    return false;
  }

  protected clearTurnHookContext(_sessionId: string): void {}

  /** Point the protocol adapter at the resolved executable and environment. */
  protected abstract configureProtocol(
    executablePath: string,
    env: Record<string, string> | null,
    sessionId?: string,
    workspacePath?: string,
    mcpServers?: NonNullable<SessionOptions['mcpServers']>,
  ): void | Promise<void>;

  protected isNativeSlashCommand(
    _message: string,
    _workspacePath?: string,
    _sessionId?: string,
  ): boolean | Promise<boolean> {
    return false;
  }

  constructor(loaders: HeadlessCliEnvironmentLoaders, unifiedMcpTransport?: 'http') {
    super();
    this.mcpConfigService = getMcpConfigService({
      unifiedMcpTransport,
      mcpConfigLoader: loaders.mcpConfigLoader,
      claudeSettingsEnvLoader: null,
      shellEnvironmentLoader: loaders.shellEnvironmentLoader,
    });
  }

  async initialize(config: ProviderConfig): Promise<void> {
    this.config = config;
  }

  getProviderName(): AIProviderType {
    return this.descriptor.providerName;
  }

  getName(): string {
    return this.descriptor.providerName;
  }

  getDisplayName(): string {
    return this.descriptor.displayName;
  }

  getDescription(): string {
    return this.descriptor.description;
  }

  getProviderSessionData(sessionId: string): any {
    const { providerSessionId } = this.sessions.getProviderSessionData(sessionId);
    return { providerSessionId };
  }

  getInitData(): { model: string; mcpServerCount: number; isResumedSession: boolean } | null {
    return this._initData;
  }

  async cancelStream(_sessionId?: string): Promise<void> {
    this.abort();
  }

  cleanupSession(sessionId: string): void {
    this.sessions.deleteSession(sessionId);
  }

  /**
   * Locate the CLI without requiring it to be on the Electron process's PATH.
   *
   * A GUI-launched app has only `/usr/bin:/bin:/usr/sbin:/sbin`, which misses
   * every location either vendor installs to. Probing the known paths is what
   * keeps the settings panel and the provider from disagreeing.
   */
  protected resolveExecutable(): string | undefined {
    const loaders = this.getLoaders();
    const override = loaders.executablePathLoader?.();
    if (override) return override;

    const pathValue = loaders.enhancedPathLoader?.() || process.env.PATH;
    const home = os.homedir();
    const candidates: string[] = [];

    for (const relative of this.descriptor.homeRelativeInstallPaths) {
      candidates.push(path.join(home, ...relative.split('/')));
    }
    for (const entry of (pathValue ?? '').split(path.delimiter)) {
      const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
      if (trimmed) candidates.push(path.join(trimmed, this.descriptor.executableName));
    }

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // Unreadable path: keep looking rather than failing detection.
      }
    }
    return undefined;
  }

  protected isInstalled(): boolean {
    const command = this.resolveExecutable() ?? this.descriptor.executableName;
    try {
      execFileSync(command, ['--version'], {
        stdio: 'pipe',
        timeout: 5000,
        env: this.buildChildEnvironment() ?? undefined,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Build the child environment from the user's login shell plus the enhanced
   * PATH, then scrub provider API keys.
   *
   * The scrub is the `ANTHROPIC_API_KEY` rule from CLAUDE.md: Nimbalyst must
   * never let an unrelated key in the user's shell become an implicit billing
   * source. Vendor-specific keys (`CURSOR_API_KEY`, `XAI_API_KEY`) are scrubbed
   * for the same reason — the user's CLI login is the only credential these
   * providers are authorised to use.
   *
   * Cursor passes this map unchanged to its child. Grok's ACP spawn merges
   * it over `process.env` and must scrub again after that merge: absence here
   * cannot mask an inherited value there.
   */
  protected buildChildEnvironment(): Record<string, string> {
    return buildHeadlessChildEnvironment(this.getLoaders());
  }

  async *sendMessage(
    message: string,
    documentContext?: DocumentContext,
    sessionId?: string,
    _messages?: any[],
    workspacePath?: string,
    attachments?: ChatAttachment[],
  ): AsyncIterableIterator<StreamChunk> {
    const unusableWorkspace = describeUnusableWorkspacePath(workspacePath);
    if (unusableWorkspace || !workspacePath) {
      yield { type: 'error', error: unusableWorkspace ?? 'No project folder is set for this session.' };
      return;
    }

    const systemPrompt = await this.buildSessionSystemPrompt(documentContext, sessionId);
    const { userMessageAddition, messageWithContext } = buildUserMessageAddition(message, documentContext);

    if (sessionId && (systemPrompt || userMessageAddition)) {
      this.emit('promptAdditions', {
        sessionId,
        systemPromptAddition: systemPrompt || null,
        userMessageAddition,
        attachments: [],
        timestamp: Date.now(),
      });
    }

    let prompt = messageWithContext;
    const hooks = this.descriptor.runsProjectHooks === true && !!sessionId;
    let hookContext: string[] = [];
    if (hooks) {
      const context: string[] = [];
      if (!this.hookStartedSessions.has(sessionId!)) {
        this.hookStartedSessions.add(sessionId!);
        context.push(...(await runProjectHooks(workspacePath, 'SessionStart', {
          session_id: sessionId, source: _messages && _messages.length > 0 ? 'resume' : 'startup',
        })).context);
        if (!this.descriptor.hasNativeSkillLoader) {
          const skills = await workspaceSkillIndex(workspacePath);
          if (skills) context.push(skills);
        }
      }
      const submitted = await userPromptSubmit(sessionId!, workspacePath, message);
      if (submitted.block) {
        yield { type: 'error', error: `A project hook blocked this prompt: ${submitted.block}` };
        return;
      }
      hookContext = [...context, ...submitted.context];
      if (hookContext.length > 0 && !this.setTurnHookContext(sessionId!, hookContext)) {
        prompt = withHookContext(prompt, hookContext);
      }
    }
    if (await this.isNativeSlashCommand(message, workspacePath, sessionId)) prompt = message.trim();

    if (sessionId) {
      const metadataToLog: Record<string, unknown> = this.withPromptProvenanceMetadata(documentContext);
      if (documentContext?.mode) metadataToLog.mode = documentContext.mode;
      await this.logAgentMessageBestEffort(
        sessionId,
        'input',
        prompt,
        Object.keys(metadataToLog).length > 0 ? { metadata: metadataToLog } : undefined,
      );
    }

    const abortController = new AbortController();
    this.abortController = abortController;
    let fullText = '';
    let executablePath: string | undefined;

    try {
      const permission = this.requestTurnPermission(workspacePath, documentContext?.permissionsPath);
      if (permission.decision !== 'allow') {
        yield { type: 'error', error: permission.reason ?? 'Turn denied' };
        return;
      }

      executablePath = this.resolveExecutable();
      if (!executablePath && !this.isInstalled()) {
        yield { type: 'error', error: this.descriptor.notInstalledMessage };
        return;
      }
      const allowedMcp = (await this.sessionDirectives.selection(sessionId)).mcpServers;
      const configured = await this.mcpConfigService.getMcpServersConfig({
        sessionId,
        workspacePath: documentContext?.mcpConfigWorkspacePath || workspacePath,
        profile: 'standard',
        allowlist: allowedMcp,
      });
      const mcpServers = this.filterMcpServers(configured, allowedMcp !== undefined, executablePath);
      await this.configureProtocol(
        executablePath ?? this.descriptor.executableName,
        this.buildChildEnvironment(),
        sessionId,
        workspacePath,
        mcpServers,
      );

      const existingSessionId = this.sessions.getSessionId(sessionId || '');
      const branchSource = this.descriptor.supportsNativeBranch ? documentContext?.branchedFromProviderSessionId : undefined;
      const isResumedSession = !!(existingSessionId || branchSource);
      const resolvedModel = this.config?.model || this.getDefaultModelId();

      const sessionOptions = {
        workspacePath,
        model: resolvedModel,
        systemPrompt,
        mcpServers,
        permissionMode: permission.permissionMode ?? undefined,
        raw: {
          builtinCore: McpConfigService.isBuiltinCore(configured.nimbalyst),
          permissionsPath: documentContext?.permissionsPath,
          effortLevel: this.config?.effortLevel,
          thinkingMode: this.config?.thinkingMode,
        },
      };
      const session = existingSessionId
        ? await this.protocol.resumeSession(existingSessionId, sessionOptions)
        : branchSource
          ? await this.protocol.forkSession(branchSource, sessionOptions)
          : await this.protocol.createSession(sessionOptions);

      // Persist the provider session id before the turn runs. Both CLIs mint
      // the id up front precisely so a turn that dies early still leaves a
      // resumable session behind.
      if (sessionId && session.id && session.id !== existingSessionId) {
        this.sessions.captureSessionId(sessionId, session.id);
      }

      this._initData = {
        // A protocol that can observe the agent's model wins over the one we
        // asked for: reporting a model the agent did not run is worse than not
        // offering the choice at all.
        model: session.appliedModel ?? resolvedModel,
        mcpServerCount: session.deliveredMcpServerCount ?? 0,
        isResumedSession,
      };

      const transcriptAdapter = new AgentProtocolTranscriptAdapter(null, sessionId ?? '');
      transcriptAdapter.userMessage(
        prompt,
        documentContext?.mode === 'planning' ? 'planning' : 'agent',
        attachments as any,
      );

      let context: Pick<StreamChunk, 'contextFillTokens' | 'contextWindow'> = {};
      let contextCompacted = false;
      let turnUsage: ProtocolEvent['usage'];
      // A blocking Stop hook sends its reason back once per turn, as Claude Code does.
      const turnCalls = new Map<string, TurnToolCall>();
      let content = prompt;
      for (let pass = 0; ; pass++) {
      let stopFeedback: string | null = null;
      for await (const event of this.protocol.sendMessage(session, {
        content,
        attachments: pass === 0 ? attachments : undefined,
        sessionId,
        mode: documentContext?.mode || 'agent',
        abortSignal: abortController.signal,
      })) {
        if (abortController.signal.aborted) {
          throw new Error('Operation cancelled');
        }

        if (sessionId) {
          try {
            await this.storeRawEventIfPresent(event, sessionId);
          } catch {
            // DB not available -- non-critical.
          }
        }

        // A provider that declares `'structured'` fidelity has the workspace
        // watcher's attribution switched OFF, so these chunks are the ONLY way
        // its edits reach the Files Edited sidebar and the diff view. Emitting
        // nothing here would make the edits silently vanish -- the failure the
        // whole transport choice was meant to avoid.
        for (const snapshot of this.buildEditSnapshots(event)) {
          yield snapshot;
        }

        if (event.metadata?.contextCompacted === true) {
          context = {};
          contextCompacted = true;
        }
        if (event.contextFillTokens !== undefined && event.contextWindow !== undefined) {
          context = { contextFillTokens: event.contextFillTokens, contextWindow: event.contextWindow };
          yield { type: 'context_usage', ...context };
        }
        // A tool-only turn can finish without a final assistant message.
        if (event.type === 'complete' || event.type === 'error') await this.flushPendingWrites();
        // Keep partial text available even if ACP reports a limit or refusal.
        if (event.type === 'complete' && sessionId && fullText) {
          await this.storeAssistantResponse(sessionId, fullText);
          await this.processTranscriptMessages(sessionId);
        }
        for (const item of transcriptAdapter.processEvent(event)) {
          switch (item.kind) {
            case 'text':
              fullText += item.text;
              yield { type: 'text', content: item.text };
              break;
            case 'tool_call':
              if (hooks) await this.recordHookToolCall(turnCalls, sessionId!, workspacePath, item.toolCall);
              yield { type: 'tool_call', toolCall: item.toolCall };
              break;
            case 'tool_result':
              if (hooks) await this.recordHookToolCall(turnCalls, sessionId!, workspacePath, item.toolResult);
              break;
            case 'complete':
              turnUsage = accumulateUsage(turnUsage, item.event.usage);
              if (hooks && pass === 0 && !abortController.signal.aborted) {
                const reasons = await stopHookReasons(sessionId!, workspacePath, message, fullText, [...turnCalls.values()]);
                if (reasons.length > 0) {
                  stopFeedback = reasons.join('\n\n');
                  break;
                }
              }
              yield {
                type: 'complete',
                content: item.event.content,
                isComplete: true,
                usage: turnUsage,
                ...context,
                ...(contextCompacted ? { contextCompacted: true } : {}),
              };
              break;
            case 'error':
              yield { type: 'error', error: item.message };
              break;
            case 'raw_event':
            case 'reasoning':
            case 'unknown':
              break;
          }
        }
      }
      if (stopFeedback === null || abortController.signal.aborted) break;
      content = stopFeedback;
      fullText = '';
      if (sessionId) {
        await this.logAgentMessageBestEffort(sessionId, 'input', content, { metadata: { source: 'stop-hook' } });
      }
      }
    } catch (error) {
      if (error instanceof AgentTurnInterruptedError) throw error;
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isAbort = abortController.signal.aborted || /abort|cancel/i.test(errorMessage);
      if (!isAbort) {
        await this.flushPendingWrites();
        if (['E2BIG', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException)?.code ?? '') || /\b(?:E2BIG|ENAMETOOLONG)\b/i.test(errorMessage)) {
          yield { type: 'error', error: `${this.descriptor.displayName} prompt was too large to start the CLI. Shorten the prompt or reduce the attached document context and try again.` };
        } else if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || /\bENOENT\b/i.test(errorMessage)) {
          yield { type: 'error', error: this.descriptor.notInstalledMessage };
        } else if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '') || /\b(?:EACCES|EPERM)\b/i.test(errorMessage)) {
          yield { type: 'error', error: `${this.descriptor.displayName} CLI was found at "${executablePath ?? this.descriptor.executableName}" but is not executable. Check its execution permissions or reinstall the CLI, then try again.` };
        } else if (errorMessage.includes(this.descriptor.notLoggedInMessage) ||
                   /not logged in|not authenticated|unauthorized|forbidden/i.test(errorMessage)) {
          yield { type: 'error', error: this.descriptor.notLoggedInMessage, isAuthError: true };
        } else {
          yield { type: 'error', error: errorMessage };
        }
      }
    } finally {
      // Cancellation or an early iterator return can skip the terminal event.
      await this.flushPendingWrites();
      if (sessionId) this.clearTurnHookContext(sessionId);
      if (this.abortController === abortController) {
        this.abortController = null;
      }
    }
  }

  /**
   * Turn a provider-reported file change into the pre/post edit snapshot
   * chunks `MessageStreamingHandler` writes as local-history tags.
   *
   * Only emitted for `'structured'` providers. A `'tool-args'` provider's
   * "before" text is the replaced *fragment* (Grok's `oldText`), not the
   * file's prior contents -- writing that as a baseline would render a diff
   * against a few lines of text and call it the whole file. Those providers
   * keep the watcher and the pre-edit tag path instead.
   */
  protected *buildEditSnapshots(event: ProtocolEvent): Generator<StreamChunk> {
    if (this.getFileChangeFidelity?.() !== 'structured') return;
    if (event.type !== 'tool_result') return;

    const result = event.toolResult?.result;
    if (!result || typeof result === 'string') return;
    const changes = (result as ToolResult).changes;
    if (!Array.isArray(changes) || changes.length === 0) return;

    const toolUseId = event.toolResult?.id
      ?? `${this.getProviderName()}-edit-${changes.length}`;
    const preEntries: Array<{ path: string; content: string; kind?: string }> = [];
    const postEntries: Array<{ path: string; content: string; kind?: string }> = [];

    for (const raw of changes) {
      const change = raw as {
        path?: unknown;
        kind?: unknown;
        beforeContent?: unknown;
        afterContent?: unknown;
      };
      if (typeof change.path !== 'string' || !change.path) continue;
      const kind = typeof change.kind === 'string' ? change.kind : 'update';

      // `beforeContent` is the provider's own record of the file before it
      // wrote. A missing one is not an empty file -- writing '' would render
      // an all-green diff -- so skip the pre-entry and let the baseline come
      // from history.
      if (typeof change.beforeContent === 'string') {
        preEntries.push({ path: change.path, content: change.beforeContent, kind });
      }
      // A delete has no post-state to record; the tag for its baseline is what
      // makes the removal reviewable.
      if (kind !== 'delete' && typeof change.afterContent === 'string') {
        postEntries.push({ path: change.path, content: change.afterContent, kind });
      }
    }

    if (preEntries.length > 0) {
      yield {
        type: 'pre_edit_snapshot',
        preEditSnapshot: {
          toolUseId,
          entries: preEntries,
          // The provider read the file itself before writing it. A
          // FileSnapshotCache lookup at this point can only be staler.
          authoritative: true,
        },
      };
    }
    if (postEntries.length > 0) {
      yield { type: 'post_edit_snapshot', postEditSnapshot: { toolUseId, entries: postEntries } };
    }
  }

  destroy(): void {
    const destroyable = this.protocol as { destroy?: () => void };
    destroyable.destroy?.();
    super.destroy();
  }

  protected abstract getDefaultModelId(): string;

  protected async buildSessionSystemPrompt(
    documentContext?: DocumentContext,
    sessionId?: string,
  ): Promise<string> {
    const { directive: sessionDirective, startupSkills, guidanceProfile } = await this.sessionDirectives.selection(sessionId);
    const hasOutOfBandNaming = this.isNamedOutOfBand(sessionId, documentContext);
    const session = sessionId ? await AISessionsRepository.get(sessionId) : undefined;
    const generateSummary = readSessionPolicy(session?.metadata).generateSummary;
    if (this.descriptor.providerName === 'mistral-vibe' || this.descriptor.providerName === 'antigravity-acp') {
      return buildCompactAgentSystemPrompt({
        provider: this.descriptor.providerName,
        documentContext,
        sessionDirective,
        hasOutOfBandNaming,
        startupSkills,
        generateSummary,
        guidanceProfile,
      });
    }

    // Same startup-skills line as OpenCode: these CLIs have no skill-listing
    // control, so the prompt names the skills to load.
    const reviewSkills = startupSkills?.length ? `Load and follow these review skills: ${startupSkills.join(', ')}.` : undefined;
    return buildClaudeCodeSystemPrompt({
      hasSessionNaming: isInternalMcpServerEnabled(),
      hasOutOfBandNaming,
      toolReferenceStyle: 'codex',
      worktreePath: documentContext?.worktreePath,
      sessionDirective: [sessionDirective, reviewSkills].filter(Boolean).join('\n\n') || undefined,
      guidanceProfile,
      generateSummary,
      isVoiceMode: false,
      enableAgentTeams: false,
      trackersEnabled: areTrackerToolsEnabled(resolveTrackersWorkspacePath(documentContext)),
    });
  }

  /**
   * Gate the whole turn up front.
   *
   * Cursor cannot pause its one-shot headless turn for an approval. Grok ACP
   * can, so it only needs the trust-level gate here and handles risky tools via
   * `session/request_permission`.
   */
  protected requestTurnPermission(
    workspacePath: string,
    permissionsPath?: string,
  ): { decision: 'allow' | 'deny'; reason?: string; permissionMode?: string | null } {
    const pathForTrust = permissionsPath || workspacePath;
    if (!pathForTrust || !BaseAgentProvider.trustChecker) {
      return { decision: 'allow' };
    }

    const trustStatus = BaseAgentProvider.trustChecker(pathForTrust);
    if (!trustStatus.trusted) {
      return {
        decision: 'deny',
        reason: `Workspace is not trusted. Please trust this workspace to use ${this.descriptor.displayName}.`,
      };
    }
    if (trustStatus.mode === 'bypass-all' || trustStatus.mode === 'allow-all') {
      return { decision: 'allow', permissionMode: trustStatus.mode };
    }
    if (this.descriptor.supportsToolPermissions) {
      return { decision: 'allow', permissionMode: trustStatus.mode };
    }
    return { decision: 'deny', reason: this.descriptor.permissionModeMessage };
  }

  /**
   * Keep a turn's tool calls for the Stop hooks' transcript, and run the
   * PostToolUse (or PostToolUseFailure) hooks once a call has its result. The
   * CLI already has the result, so their context cannot reach the model;
   * they run for what they record (the AWM report check).
   */
  private async recordHookToolCall(
    calls: Map<string, TurnToolCall>,
    sessionId: string,
    workspacePath: string,
    raw: unknown,
  ): Promise<void> {
    const t = (raw ?? {}) as Record<string, unknown>;
    const id = typeof t.id === 'string' && t.id ? t.id : `call-${calls.size + 1}`;
    const known = calls.get(id);
    const rawName = typeof t.name === 'string' && t.name && t.name !== 'unknown' ? t.name : '';
    const name = rawName || known?.name || (typeof t.name === 'string' ? t.name : '');
    const input = (t.arguments && typeof t.arguments === 'object' ? t.arguments : known?.input ?? {}) as Record<string, unknown>;
    const resultObj = t.result && typeof t.result === 'object' ? (t.result as Record<string, unknown>) : null;
    const resultFailed = resultObj !== null
      && (resultObj.success === false || resultObj.status === 'failed' || resultObj.isError === true);
    const isError = (t.isError === true || resultFailed || known?.isError === true) || undefined;
    const call: TurnToolCall = { id, name, input, isError };
    calls.set(id, call);
    let posted = this.hookPostedCalls.get(calls);
    if (!posted) {
      posted = new Set<string>();
      this.hookPostedCalls.set(calls, posted);
    }
    if (t.result === undefined || !name || posted.has(id)) return;
    posted.add(id);
    const result = typeof t.result === 'string' ? t.result : safeJSONSerialize(t.result);
    await runProjectHooks(workspacePath, call.isError ? 'PostToolUseFailure' : 'PostToolUse', call.isError
      ? { session_id: sessionId, tool_name: name, tool_input: input, error: result }
      : { session_id: sessionId, tool_name: name, tool_input: input, tool_response: result }, name);
  }

  private static hookCallKey(sessionId: string | undefined, toolName: string, toolInput: unknown): string {
    return `${sessionId ?? ''}\n${toolName}\n${safeJSONSerialize(toolInput ?? {})}`;
  }

  /**
   * The project PreToolUse hooks' denial for a call the CLI checks natively
   * before it runs. The CLI gives the reason to the model, which can retry in
   * the same turn. A cleared call skips the hooks once at its ACP approval.
   */
  protected async projectPreToolUseDenial(request: {
    nimbalystSessionId?: string;
    workspacePath: string;
    toolName: string;
    toolInput: Record<string, unknown>;
  }): Promise<string | null> {
    if (!this.descriptor.runsProjectHooks || !request.workspacePath) return null;
    const denial = (await runProjectHooks(request.workspacePath, 'PreToolUse', {
      session_id: request.nimbalystSessionId,
      tool_name: request.toolName,
      tool_input: request.toolInput,
    }, request.toolName)).block;
    if (!denial) {
      const now = Date.now();
      for (const [key, at] of this.hookClearedCalls) {
        if (now - at > HOOK_CLEARANCE_MS) this.hookClearedCalls.delete(key);
      }
      this.hookClearedCalls.set(
        HeadlessCliAgentProvider.hookCallKey(request.nimbalystSessionId, request.toolName, request.toolInput), now,
      );
    }
    return denial;
  }

  private takeHookClearance(request: GrokACPPermissionRequest): boolean {
    const key = HeadlessCliAgentProvider.hookCallKey(request.nimbalystSessionId, request.toolName, request.toolInput);
    const at = this.hookClearedCalls.get(key);
    this.hookClearedCalls.delete(key);
    return at !== undefined && Date.now() - at <= HOOK_CLEARANCE_MS;
  }

  protected async handleProtocolPermissionRequest(
    request: GrokACPPermissionRequest,
  ): Promise<GrokACPPermissionDecision> {
    const permissionsPath = request.permissionsPath || request.workspacePath;
    // Project PreToolUse hooks (shell guards, AWM role limits) run before any
    // trust shortcut, so an allow-all workspace still gets them. A call the
    // native hook just cleared with the same input is not checked twice.
    if (this.descriptor.runsProjectHooks && request.workspacePath && !this.takeHookClearance(request)) {
      const denial = (await runProjectHooks(request.workspacePath, 'PreToolUse', {
        session_id: request.nimbalystSessionId,
        tool_name: request.toolName,
        tool_input: request.toolInput ?? {},
      }, request.toolName)).block;
      if (denial) {
        await this.logAgentMessageBestEffort(request.nimbalystSessionId ?? '', 'output',
          `A project hook blocked ${request.toolName}: ${denial}`);
        return { decision: 'deny' as const, scope: 'once' as const };
      }
    }
    const trust = BaseAgentProvider.trustChecker?.(permissionsPath);
    if (!trust) return { decision: 'allow' as const, scope: 'once' as const };
    if (!trust.trusted) return { decision: 'deny' as const, scope: 'once' as const };
    if (trust.mode === 'bypass-all') {
      return { decision: 'allow' as const, scope: 'once' as const };
    }
    if (
      trust.mode === 'allow-all'
      && (['Edit', 'Write', 'MultiEdit', 'Read', 'Glob', 'Grep', 'LS', 'NotebookEdit'].includes(request.toolName)
        || (request.builtinCore && isRoutineCoreTool(request.toolName)))
    ) {
      return { decision: 'allow' as const, scope: 'once' as const };
    }

    const input = request.toolInput ?? {};
    const pattern = generateToolPattern(request.toolName, input);
    if (
      BaseAgentProvider.permissionPatternChecker
      && await BaseAgentProvider.permissionPatternChecker(permissionsPath, pattern)
    ) {
      this.permissions.sessionApprovedPatterns.add(pattern);
      return { decision: 'allow' as const, scope: 'always' as const };
    }

    const authorization = await handleToolPermissionFallback(
      {
        permissions: this.permissions,
        logSecurity: (message, data) => this.logSecurity(message, data),
        logAgentMessage: (sessionId, content) =>
          this.logAgentMessage(sessionId, this.getProviderName(), 'output', content),
        emit: (event, payload) => this.emit(event, payload),
        pollForPermissionResponse: (sessionId, requestId, signal) =>
          this.pollForPermissionResponse(sessionId, requestId, signal),
        savePattern: BaseAgentProvider.permissionPatternSaver ?? undefined,
        logError: (message, error) => console.error(message, error),
      },
      {
        toolName: request.toolName,
        input,
        options: { signal: request.signal, toolUseID: request.requestId },
        sessionId: request.nimbalystSessionId,
        workspacePath: permissionsPath,
      },
    );
    return {
      decision: authorization.behavior === 'allow' ? 'allow' as const : 'deny' as const,
      scope: 'once' as const,
    };
  }

  private async processTranscriptMessages(sessionId: string): Promise<void> {
    try {
      if (TranscriptMigrationRepository.hasService()) {
        await TranscriptMigrationRepository.getService()
          .processNewMessages(sessionId, this.getProviderName());
      }
    } catch {
      // Best effort -- the session reload catches up via ensureUpToDate.
    }
  }

  private async storeAssistantResponse(sessionId: string, text: string): Promise<void> {
    // Keep the complete response in the shared item.completed format for search
    // and for providers that project a single assistant message per turn.
    const event = {
      type: 'item.completed',
      item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    };
    try {
      await this.logAgentMessage(
        sessionId,
        this.getProviderName(),
        'output',
        JSON.stringify(event),
        {
          eventType: 'item.completed',
          ...(this.descriptor.streamedAssistantText && { streamedAssistantText: true }),
        },
        false,
        undefined,
        true,
      );
    } catch {
      // Best effort.
    }
  }

  private async storeRawEventIfPresent(event: ProtocolEvent, sessionId: string): Promise<void> {
    if (event.type !== 'raw_event' || !event.metadata?.rawEvent) return;

    const { content, usedFallback } = safeJSONSerialize(event.metadata.rawEvent);
    const rawEventType = readRawEventType(event.metadata.rawEvent);
    const body = usedFallback
      ? JSON.stringify({ type: rawEventType, valueType: typeof event.metadata.rawEvent, fallback: true })
      : content;
    const metadata = {
      eventType: rawEventType,
      rawEventSerializationFallback: usedFallback,
      ...(this.descriptor.streamedAssistantText && { streamedAssistantText: true }),
    };

    // Awaiting each ACP update forces a separate queue flush per chunk.
    // Permission requests and prompt results still wait for persistence.
    if (rawEventType === 'session/update') {
      this.logAgentMessageNonBlocking(sessionId, this.getProviderName(), 'output', body, metadata, false, undefined, false);
    } else {
      await this.logAgentMessage(sessionId, this.getProviderName(), 'output', body, metadata, false, undefined, false);
    }
  }
}

function readRawEventType(rawEvent: unknown): string {
  if (rawEvent && typeof rawEvent === 'object') {
    const record = rawEvent as Record<string, unknown>;
    for (const key of ['type', 'method'] as const) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return 'unknown';
}
