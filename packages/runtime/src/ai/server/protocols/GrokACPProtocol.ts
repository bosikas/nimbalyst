/**
 * Grok Build ACP protocol adapter.
 *
 * Runs the authenticated Grok CLI as `grok agent stdio` and speaks ACP v1 via
 * the official client SDK. Grok's ACP updates retain the same raw input,
 * output, and diff blocks as its legacy `-p --output-format streaming-json`
 * surface, while keeping stdin open for permission and extension round-trips.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { Readable, Writable } from 'stream';
import {
  ClientSideConnection,
  RequestError,
  ndJsonStream,
} from '@agentclientprotocol/sdk';
import type {
  CancelNotification,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  McpServer,
  PermissionOption,
  PromptResponse,
  RequestId,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModelState,
  SessionNotification,
  ToolCallUpdate,
  Usage,
} from '@agentclientprotocol/sdk';
import {
  mapGrokAcpSessionUpdate,
  readGrokACPUpdateEnvelope,
} from './headless/GrokBuildRecordMapper';
import { launchInDirectory, stdioServerCwd } from './mcpStdioCwd';
export {
  mapGrokAcpSessionUpdate,
  readGrokACPUpdateEnvelope,
} from './headless/GrokBuildRecordMapper';
import { buildAcpAttachmentBlocks } from './acpAttachmentBlocks';
import { scrubProviderApiKeys } from '../providerApiKeyScrub';
import { AgentTurnInterruptedError } from './ProtocolInterface';
import type {
  AgentProtocol,
  MCPServerConfig,
  ProtocolEvent,
  ProtocolMessage,
  ProtocolSession,
  SessionOptions,
} from './ProtocolInterface';
import type { ToolPermissionScope } from '../providers/ProviderPermissionMixin';

const PLATFORM = 'grok-build-acp';
const DEFAULT_ARGS = ['agent', 'stdio'];
const STDERR_TAIL_LIMIT = 64 * 1024;

type ACPClientConnection = InstanceType<typeof ClientSideConnection>;

export interface GrokACPPermissionDecision {
  decision: 'allow' | 'deny';
  scope: ToolPermissionScope;
}

export interface GrokACPPermissionRequest {
  builtinCore?: boolean;
  requestId: string;
  /** Provider-side ACP session id. */
  sessionId: string;
  /** Host session id used by Nimbalyst's permission persistence/UI. */
  nimbalystSessionId?: string;
  workspacePath: string;
  permissionsPath?: string;
  toolName: string;
  providerToolName: string;
  toolTitle: string;
  toolKind?: string | null;
  toolInput?: unknown;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
  signal: AbortSignal;
}

export interface GrokAskUserQuestionRequest extends Record<string, unknown> {
  /** Provider-side ACP session id, as sent by Grok. */
  sessionId: string;
  toolCallId: string;
  questions: Array<{
    question: string;
    options?: Array<{ label: string; description?: string }> | null;
    multiSelect?: boolean | null;
  }>;
  mode?: string;
  /**
   * Host session id the question belongs to. The handler is an application-wide
   * static while questions arrive per session, so this — not "the active
   * session" — is what routes the prompt to the transcript that asked.
   * Absent when no turn is active for the ACP session (nothing to answer into).
   */
  nimbalystSessionId?: string;
  workspacePath?: string;
  /** Aborts when the turn is cancelled, so a pending question can settle. */
  signal?: AbortSignal;
}

export interface GrokAskUserQuestionResponse extends Record<string, unknown> {
  outcome: 'accepted' | 'cancelled';
  answers: Record<string, string | string[]>;
  partial_answers: boolean;
}

/**
 * Slice B's extension seam: install a handler that presents Grok's native
 * questions and resolves with the captured xAI response schema.
 */
export type GrokAskUserQuestionHandler = (
  request: GrokAskUserQuestionRequest,
) => Promise<GrokAskUserQuestionResponse>;

export type AcpFormElicitationHandler = (
  request: Extract<CreateElicitationRequest, { mode: 'form' }>,
  context: { sessionId: string; workspacePath: string; signal: AbortSignal },
) => Promise<CreateElicitationResponse>;

interface AcpAgentBehavior {
  platform: string;
  displayName: string;
  command: string;
  args: string[];
  mapUpdate(update: Record<string, unknown>, workspacePath: string): ProtocolEvent[];
  onActiveTurnUpdate?(sessionId: string, update: Record<string, unknown>): void;
  createTurnGuard?(): (event: ProtocolEvent) => string | undefined;
  getUsage(response: PromptResponse): ProtocolEvent['usage'];
  formatError(error: unknown): string;
  configureSession?(connection: ACPClientConnection, sessionId: string, options: SessionOptions, config: SessionConfigOption[]): Promise<string | undefined>;
  onPromptPrepared?(session: ProtocolSession, message: ProtocolMessage, systemPrompt: string | undefined, attachmentCount: number, nativeInstructions: boolean): void;
  resolveLaunch?(command: string, args: string[]): { command: string; args: string[] };
  launchFromWorkspace?: boolean;
  authentication?(): { methodId?: string; env: NodeJS.ProcessEnv };
  onSessionUpdate?(update: SessionNotification['update']): void;
  isCompactionPrompt?(message: ProtocolMessage): boolean;
  normalizeToolInput?(input: Record<string, unknown>): Record<string, unknown>;
  normalizeToolName?(title: string, mcpNames: readonly string[], input: unknown, nativeName: unknown): string;
  resumeWithoutReplay?: boolean;
  supportsFork?: boolean;
  forkFromStorage?: boolean;
  supportsAttachments?: boolean;
  supportsSseMcp?: boolean;
}

export interface GrokACPProtocolDeps {
  spawnProcess?: typeof spawn;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  initialCwd?: string;
  onPermissionRequest?: (
    request: GrokACPPermissionRequest,
  ) => Promise<GrokACPPermissionDecision>;
  onAskUserQuestion?: GrokAskUserQuestionHandler;
  onFormElicitation?: AcpFormElicitationHandler;
}

interface GrokSessionRaw extends Record<string, unknown> {
  workspacePath: string;
  options: SessionOptions;
  initializeMeta?: Record<string, unknown> | null;
}

/**
 * What was actually handed to Grok for one ACP session id.
 *
 * MCP servers and the model are delivered exactly once — at `session/new` or
 * `session/load` — and a long-lived Grok process keeps whatever it was given.
 * A later turn that re-resolves a different server set does not change what the
 * agent holds, so the delivered numbers reported to the host must come from
 * here rather than from the freshly resolved options.
 */
interface GrokSessionState {
  deliveredMcpServerCount: number;
  models: SessionModelState | null;
  config: SessionConfigOption[];
  nativeSystemPrompt?: string;
}

interface ActiveTurnState {
  pendingTools?: Map<string, ToolCallUpdate>;
  builtinCore: boolean;
  cancelDeadline?: ReturnType<typeof setTimeout>;
  sessionId: string;
  nimbalystSessionId?: string;
  workspacePath: string;
  mcpNames: readonly string[];
  permissionsPath?: string;
  signal: AbortSignal;
  finished: AbortController;
  requestId?: RequestId;
  queue: AsyncEventQueue<ProtocolEvent>;
  checkInterruption?: (event: ProtocolEvent) => string | undefined;
  interruptionError?: string;
}

class AsyncEventQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private done = false;

  push(item: T): void {
    if (this.done) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  finish(): void {
    if (this.done) return;
    this.done = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ value: undefined as T, done: true });
    }
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      return { value: this.items.shift() as T, done: false };
    }
    if (this.done) {
      return { value: undefined as T, done: true };
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

export class AcpStdioAgentProtocol implements AgentProtocol {
  readonly platform: string;

  private readonly spawnProcess: typeof spawn;
  private readonly initialCwd?: string;
  private readonly commandWasInjected: boolean;
  private command: string;
  private readonly args: string[];
  private extraEnv: Record<string, string>;
  private readonly onPermissionRequest?: GrokACPProtocolDeps['onPermissionRequest'];
  private onAskUserQuestion?: GrokAskUserQuestionHandler;
  private readonly onFormElicitation?: AcpFormElicitationHandler;

  private childProcess: ChildProcessWithoutNullStreams | null = null;
  protected connection: ACPClientConnection | null = null;
  private launchWorkspace?: string;
  private initializationPromise: Promise<void> | null = null;
  private initializeMeta: Record<string, unknown> | null = null;
  protected agentCapabilities: Record<string, unknown> | null = null;
  protected agentInfo: { name?: string; version?: string } | null = null;
  private processExitError: Error | null = null;
  private destroying = false;
  private readonly sessionStates = new Map<string, GrokSessionState>();
  private readonly activeTurns = new Map<string, ActiveTurnState>();

  constructor(private readonly agent: AcpAgentBehavior, deps?: GrokACPProtocolDeps) {
    this.platform = agent.platform;
    this.spawnProcess = deps?.spawnProcess ?? spawn;
    this.initialCwd = deps?.initialCwd;
    this.commandWasInjected = deps?.command !== undefined;
    this.command = deps?.command ?? agent.command;
    this.args = deps?.args ?? agent.args;
    this.extraEnv = deps?.env ?? {};
    this.onPermissionRequest = deps?.onPermissionRequest;
    this.onAskUserQuestion = deps?.onAskUserQuestion;
    this.onFormElicitation = deps?.onFormElicitation;
  }

  setExecutablePath(executablePath: string): void {
    if (!this.commandWasInjected) this.command = executablePath;
  }

  setProcessEnv(env: Record<string, string> | null): void {
    this.extraEnv = env ?? {};
  }

  setAskUserQuestionHandler(handler: GrokAskUserQuestionHandler | null): void {
    this.onAskUserQuestion = handler ?? undefined;
  }

  async createSession(options: SessionOptions): Promise<ProtocolSession> {
    const cwd = await resolveGrokCwd(options.workspacePath);
    const connection = await this.getConnection(cwd);
    const mcpServers = convertGrokMcpServers(options.mcpServers, this.agent.supportsSseMcp, cwd);
    const meta = this.sessionRequestMeta(options);
    let result;
    try {
      result = await connection.newSession({
        cwd,
        mcpServers,
        ...(meta ? { _meta: meta } : {}),
      });
    } catch (error) {
      throw new Error(`Failed to create ${this.agent.displayName} ACP session: ${this.formatError(error)}`);
    }

    const state: GrokSessionState = {
      deliveredMcpServerCount: mcpServers.length,
      models: result.models ?? null,
      config: result.configOptions ?? [],
      ...(this.deliversNativeSystemPrompt(options) ? { nativeSystemPrompt: options.systemPrompt } : {}),
    };
    this.sessionStates.set(result.sessionId, state);
    const appliedModel = await this.configureSession(connection, result.sessionId, options, state);
    return this.buildSession(result.sessionId, options, cwd, state, appliedModel);
  }

  async resumeSession(sessionId: string, options: SessionOptions): Promise<ProtocolSession> {
    const cwd = await resolveGrokCwd(options.workspacePath);
    let connection = await this.getConnection(cwd);

    let state = this.sessionStates.get(sessionId);
    if (
      state?.nativeSystemPrompt !== undefined
      && options.systemPrompt !== undefined
      && state.nativeSystemPrompt !== options.systemPrompt
    ) {
      // Native session-level system prompt changed: reconnect so session/resume delivers it.
      this.destroy();
      connection = await this.getConnection(cwd);
      state = undefined;
    }
    if (!state) {
      const mcpServers = convertGrokMcpServers(options.mcpServers, this.agent.supportsSseMcp, cwd);
      const meta = this.sessionRequestMeta(options);
      let result;
      try {
        const request = { sessionId, cwd, mcpServers, ...(meta ? { _meta: meta } : {}) };
        result = this.agent.resumeWithoutReplay
          ? await connection.resumeSession(request)
          : await connection.loadSession(request);
      } catch (error) {
        // Never mint a replacement here. The caller persisted this provider id,
        // and silently replacing it would orphan the existing Grok history.
        throw new Error(
          `Failed to load persisted ${this.agent.displayName} session "${sessionId}": ${this.formatError(error)}`,
        );
      }
      state = {
        deliveredMcpServerCount: mcpServers.length,
        models: result?.models ?? null,
        config: result?.configOptions ?? [],
        ...(this.deliversNativeSystemPrompt(options) ? { nativeSystemPrompt: options.systemPrompt } : {}),
      };
      this.sessionStates.set(sessionId, state);
    }
    // No redelivery path exists: ACP hands MCP servers to session/new and
    // session/load only, and Grok keeps the set it was given for the life of
    // the process. So a later turn reports the count that was actually
    // delivered, not the count it just re-resolved — claiming delivery of a
    // server the agent has never heard of is the lie this reports around.

    const appliedModel = await this.configureSession(connection, sessionId, options, state);
    return this.buildSession(sessionId, options, cwd, state, appliedModel);
  }

  private async configureSession(
    connection: ACPClientConnection,
    sessionId: string,
    options: SessionOptions,
    state: GrokSessionState,
  ): Promise<string | undefined> {
    if (this.agent.configureSession) {
      return this.agent.configureSession(connection, sessionId, options, state.config);
    }
    return this.applySessionModel(sessionId, options.model, state);
  }

  /**
   * Put the user's selected model onto the ACP session.
   *
   * `grok agent stdio` accepts `-m` as a process-level default but resets to
   * its configured model at `session/new`, so the spawn flag alone silently
   * loses the choice. `session/set_model` is the only thing that sticks
   * (verified against grok 1.0.5, which answers `{_meta:{model:{Ok:"<id>"}}}`).
   *
   * Returns the model Grok is actually on, so the host reports what ran rather
   * than what was asked for.
   */
  private async applySessionModel(
    sessionId: string,
    requestedModel: string | undefined,
    state: GrokSessionState,
  ): Promise<string | undefined> {
    const current = state.models?.currentModelId ?? undefined;
    const wanted = requestedModel ? bareGrokModelId(requestedModel) : undefined;
    if (!wanted || wanted === current) return current;

    // An unknown id is a JSON-RPC error (-32602 "unknown model id") that would
    // otherwise abort the turn, so only ask for a model Grok has offered.
    const available = state.models?.availableModels ?? [];
    if (!available.some((model) => model.modelId === wanted)) return current;

    try {
      await this.connection?.unstable_setSessionModel({ sessionId, modelId: wanted });
    } catch {
      // Losing the model choice must not lose the turn; report what is live.
      return current;
    }
    if (state.models) state.models.currentModelId = wanted;
    return wanted;
  }

  async forkSession(sessionId: string, options: SessionOptions): Promise<ProtocolSession> {
    if (!this.agent.supportsFork) return this.createSession(options);
    if (!this.agent.forkFromStorage) await this.resumeSession(sessionId, options);
    const cwd = await resolveGrokCwd(options.workspacePath);
    const connection = await this.getConnection(cwd);
    const mcpServers = convertGrokMcpServers(options.mcpServers, this.agent.supportsSseMcp, cwd);
    const meta = this.sessionRequestMeta(options);
    const result = await connection.unstable_forkSession({ sessionId, cwd, mcpServers, ...(meta ? { _meta: meta } : {}) });
    const state: GrokSessionState = {
      deliveredMcpServerCount: mcpServers.length,
      models: result.models ?? null,
      config: result.configOptions ?? [],
      ...(this.deliversNativeSystemPrompt(options) ? { nativeSystemPrompt: options.systemPrompt } : {}),
    };
    this.sessionStates.set(result.sessionId, state);
    const appliedModel = await this.configureSession(connection, result.sessionId, options, state);
    return this.buildSession(result.sessionId, options, cwd, state, appliedModel);
  }

  async *sendMessage(
    session: ProtocolSession,
    message: ProtocolMessage,
  ): AsyncIterable<ProtocolEvent> {
    const raw = session.raw as GrokSessionRaw | undefined;
    const workspacePath = raw?.workspacePath;
    if (!workspacePath) {
      yield { type: 'error', error: `${this.agent.displayName} ACP session is missing its workspace path.` };
      return;
    }
    const connection = await this.getConnection(workspacePath);

    const queue = new AsyncEventQueue<ProtocolEvent>();
    const signal = message.abortSignal ?? new AbortController().signal;
    const turn: ActiveTurnState = {
      sessionId: session.id,
      nimbalystSessionId: message.sessionId,
      workspacePath,
      builtinCore: raw.options.raw?.builtinCore === true,
      mcpNames: Object.keys(raw.options.mcpServers ?? {}),
      permissionsPath: typeof raw.options.raw?.permissionsPath === 'string'
        ? raw.options.raw.permissionsPath
        : undefined,
      signal,
      finished: new AbortController(),
      queue,
      checkInterruption: this.agent.createTurnGuard?.(),
    };
    this.activeTurns.set(session.id, turn);

    if (signal.aborted) {
      this.activeTurns.delete(session.id);
      return;
    }
    const abortHandler = () => {
      if (!turn.interruptionError) void this.cancelPrompt(session.id);
    };
    signal.addEventListener('abort', abortHandler, { once: true });

    const promptTask = (async () => {
      try {
        const systemPrompt = raw.options.systemPrompt;
        const systemResource = this.systemPromptResource(raw.options, session.id);
        const contextResources = this.promptContextResources(message);
        const prompt = await this.buildPromptBlocks(message, systemResource, contextResources);
        if (signal.aborted) return;
        const nonAttachmentCount = (systemResource ? 1 : 0) + contextResources.length + 1;
        this.agent.onPromptPrepared?.(
          session,
          message,
          systemPrompt,
          Math.max(0, prompt.length - nonAttachmentCount),
          !!systemPrompt && !systemResource,
        );
        const response = await connection.prompt({ sessionId: session.id, prompt });

        queue.push({
          type: 'raw_event',
          metadata: {
            rawEvent: {
              type: 'session/prompt_result',
              sessionId: session.id,
              response,
            },
          },
        });

        if (turn.interruptionError) return;
        const usage = this.agent.getUsage(response);
        queue.push({
          type: 'complete',
          content: '',
          ...(usage ? { usage } : {}),
          metadata: {
            stopReason: response.stopReason,
            ...(response.stopReason === 'end_turn' && this.agent.isCompactionPrompt?.(message)
              ? { contextCompacted: true } : {}),
            ...(response._meta ? { grokMeta: response._meta } : {}),
          },
        });
      } catch (error) {
        if (!signal.aborted && !turn.interruptionError) {
          queue.push({ type: 'error', error: this.formatError(error) });
        }
      } finally {
        clearTimeout(turn.cancelDeadline);
        turn.finished.abort();
        signal.removeEventListener('abort', abortHandler);
        if (this.activeTurns.get(session.id) === turn) this.activeTurns.delete(session.id);
        queue.finish();
      }
    })();

    try {
      while (true) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      await promptTask;
    }
    if (turn.interruptionError && !signal.aborted) {
      throw new AgentTurnInterruptedError(turn.interruptionError);
    }
  }

  abortSession(session: ProtocolSession): void {
    void this.cancelPrompt(session.id);
  }

  cleanupSession(session: ProtocolSession): void {
    this.activeTurns.delete(session.id);
    this.sessionStates.delete(session.id);
  }

  destroy(): void {
    this.destroying = true;
    for (const turn of this.activeTurns.values()) {
      clearTimeout(turn.cancelDeadline);
      turn.finished.abort();
      turn.queue.finish();
    }
    this.activeTurns.clear();
    this.sessionStates.clear();
    this.childProcess?.kill();
    this.childProcess = null;
    this.connection = null;
    this.initializationPromise = null;
    this.agentCapabilities = null;
    this.agentInfo = null;
    this.destroying = false;
  }

  private buildSession(
    sessionId: string,
    options: SessionOptions,
    workspacePath: string,
    state: GrokSessionState,
    appliedModel: string | undefined,
  ): ProtocolSession {
    return {
      id: sessionId,
      platform: this.platform,
      deliveredMcpServerCount: state.deliveredMcpServerCount,
      ...(appliedModel ? { appliedModel } : {}),
      raw: {
        workspacePath,
        options,
        initializeMeta: this.initializeMeta,
      } satisfies GrokSessionRaw,
    };
  }

  protected resolveWorkspaceCwd(workspacePath: string): Promise<string> {
    return resolveGrokCwd(workspacePath);
  }

  protected async getConnection(workspacePath?: string): Promise<ACPClientConnection> {
    if (this.agent.launchFromWorkspace && workspacePath && this.launchWorkspace !== workspacePath) {
      if (this.launchWorkspace && (this.connection || this.initializationPromise)) {
        if (this.activeTurns.size || (this.initializationPromise && !this.connection)) {
          throw new Error('Cannot change workspace while the agent is busy.');
        }
        this.destroy();
      }
      this.launchWorkspace = workspacePath;
    }
    if (!this.initializationPromise) {
      if (this.connection) return this.connection;
      this.initializationPromise = this.initializeConnection(workspacePath);
    }
    await this.initializationPromise;
    if (!this.connection) {
      throw new Error(`Failed to initialize the ${this.agent.displayName} ACP connection`);
    }
    return this.connection;
  }

  private async initializeConnection(workspacePath?: string): Promise<void> {
    this.processExitError = null;
    // Scrub AFTER the merge, never before. `extraEnv` is already sanitized by
    // `HeadlessCliAgentProvider.buildChildEnvironment()`, but a deleted key is
    // an absent key, and absence does not mask the `process.env` spread it is
    // layered over — every scrubbed key came straight back. An unrelated
    // `XAI_API_KEY` in the user's shell would then authenticate and bill
    // `grok agent stdio`. See CLAUDE.md's "never use environment variables as
    // implicit API key sources".
    const launch = this.agent.resolveLaunch?.(this.command, this.args) ?? { command: this.command, args: this.args };
    const authentication = this.agent.authentication?.();
    const child = this.spawnProcess(launch.command, launch.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...scrubProviderApiKeys({ ...process.env, ...this.extraEnv }),
        ...authentication?.env,
      },
      cwd: this.initialCwd ?? (this.agent.launchFromWorkspace ? workspacePath : undefined) ?? process.cwd(),
    });
    this.childProcess = child;

    let stderrTail = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_LIMIT);
    });
    child.once('error', (error) => {
      if (this.childProcess === child) this.processExitError = error;
    });
    child.once('exit', (code, signal) => {
      if (this.childProcess !== child) return;
      const exitReason = code !== null
        ? `${this.agent.displayName} ACP process exited with code ${code}`
        : `${this.agent.displayName} ACP process exited with signal ${signal ?? 'unknown'}`;
      this.processExitError = new Error(
        stderrTail.trim() ? `${exitReason}\nstderr: ${stderrTail.trim()}` : exitReason,
      );
      this.childProcess = null;
      this.connection = null;
      this.initializationPromise = null;
      this.agentCapabilities = null;
      this.agentInfo = null;
      // The agent held every session in memory. A replacement process knows
      // none of them, so the next turn must load and re-deliver rather than
      // trusting this process's delivery record.
      this.sessionStates.clear();
      if (!this.destroying) {
        for (const turn of this.activeTurns.values()) {
          if (!turn.interruptionError) turn.queue.push({ type: 'error', error: this.processExitError.message });
          turn.queue.finish();
        }
        this.activeTurns.clear();
      }
    });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = new ClientSideConnection(
      () => ({
        requestPermission: (params: RequestPermissionRequest) =>
          this.handlePermissionRequest(params),
        ...(this.onFormElicitation && {
          unstable_createElicitation: (params: CreateElicitationRequest) => this.handleElicitation(params),
        }),
        sessionUpdate: (params: SessionNotification) => {
          this.handleSessionUpdate(params);
          return Promise.resolve();
        },
        extMethod: (method: string, params: Record<string, unknown>) =>
          this.handleExtensionMethod(method, params),
        extNotification: (method: string, params: Record<string, unknown>) => {
          this.handleExtensionNotification(method, params);
          return Promise.resolve();
        },
      }),
      this.onFormElicitation ? this.observePromptRequestIds(stream) : stream,
    );
    this.connection = connection;

    try {
      const response = await connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'nimbalyst', version: '1.0.0' },
        clientCapabilities: this.onFormElicitation ? { elicitation: { form: {} } } : {},
      });
      this.initializeMeta = response._meta ?? null;
      this.agentCapabilities = (response.agentCapabilities as Record<string, unknown> | undefined) ?? null;
      this.agentInfo = response.agentInfo
        ? { name: response.agentInfo.name, version: response.agentInfo.version }
        : null;
      if (authentication?.methodId) {
        if (!response.authMethods?.some(({ id }) => id === authentication.methodId)) {
          throw new Error(`The CLI did not offer the "${authentication.methodId}" authentication method. Update the CLI or use its account sign-in.`);
        }
        await connection.authenticate({ methodId: authentication.methodId });
      }
    } catch (error) {
      const detail = this.formatError(this.processExitError ?? error);
      this.destroy();
      throw new Error(`Failed to initialize ${this.agent.displayName} ACP agent "${this.command}": ${detail}`);
    }
  }

  private observePromptRequestIds(stream: ReturnType<typeof ndJsonStream>): ReturnType<typeof ndJsonStream> {
    const writer = stream.writable.getWriter();
    return {
      readable: stream.readable,
      writable: new WritableStream({
        write: (message) => {
          if ('method' in message && message.method === 'session/prompt' && 'id' in message) {
            const params = message.params;
            const sessionId = params && typeof params === 'object' && 'sessionId' in params ? params.sessionId : undefined;
            const turn = typeof sessionId === 'string' ? this.activeTurns.get(sessionId) : undefined;
            if (turn) turn.requestId = message.id;
          }
          return writer.write(message);
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      }),
    };
  }

  private async handleElicitation(request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    if (request.mode !== 'form' || !this.onFormElicitation) return { action: 'decline' };
    const turn = 'sessionId' in request
      ? this.activeTurns.get(request.sessionId)
      : [...this.activeTurns.values()].find((active) => active.requestId === request.requestId);
    if (!turn?.nimbalystSessionId) return { action: 'cancel' };
    const signal = AbortSignal.any([turn.signal, turn.finished.signal]);
    if (signal.aborted) return { action: 'cancel' };
    const response = await this.onFormElicitation(request, {
      sessionId: turn.nimbalystSessionId,
      workspacePath: turn.workspacePath,
      signal,
    });
    return signal.aborted ? { action: 'cancel' } : response;
  }

  private handleSessionUpdate(params: SessionNotification): void {
    this.agent.onSessionUpdate?.(params.update);
    if (this.agent.configureSession && params.update.sessionUpdate === 'config_option_update') {
      const state = this.sessionStates.get(params.sessionId);
      if (state) state.config = params.update.configOptions;
    }
    const turn = this.activeTurns.get(params.sessionId);
    if (!turn) return;

    // Vibe 3 sends only toolCallId in permission requests. Keep pending
    // descriptions scoped to this turn, dropping them on terminal updates.
    const delta = params.update;
    if (this.agent.platform === 'mistral-vibe-acp'
      && (delta.sessionUpdate === 'tool_call' || delta.sessionUpdate === 'tool_call_update')) {
      const tools = turn.pendingTools ??= new Map();
      if (delta.status === 'completed' || delta.status === 'failed') tools.delete(delta.toolCallId);
      else {
        const previous = tools.get(delta.toolCallId);
        tools.set(delta.toolCallId, {
          toolCallId: delta.toolCallId, title: delta.title ?? previous?.title,
          kind: delta.kind ?? previous?.kind, rawInput: delta.rawInput ?? previous?.rawInput,
          _meta: delta._meta ?? previous?._meta,
        });
      }
    }

    const rawEvent = {
      jsonrpc: '2.0',
      method: 'session/update',
      params,
    };
    turn.queue.push({
      type: 'raw_event',
      metadata: { rawEvent },
    });

    const update = readGrokACPUpdateEnvelope(rawEvent);
    if (!update) return;
    if (turn.nimbalystSessionId && !turn.signal.aborted && !turn.interruptionError) {
      this.agent.onActiveTurnUpdate?.(turn.nimbalystSessionId, update);
    }
    const mappedUpdate = update.sessionUpdate === 'tool_call' && typeof update.title === 'string' && this.agent.normalizeToolName
      ? { ...update, title: this.agent.normalizeToolName(update.title, turn.mcpNames, update.rawInput, update.name) }
      : update;
    for (const event of this.agent.mapUpdate(mappedUpdate, turn.workspacePath)) {
      turn.queue.push(event);
      if (!turn.signal.aborted && !turn.interruptionError) {
        turn.interruptionError = turn.checkInterruption?.(event);
        if (turn.interruptionError) void this.cancelPrompt(turn.sessionId);
      }
    }
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const turn = this.activeTurns.get(params.sessionId);
    const pending = turn?.pendingTools?.get(params.toolCall.toolCallId);
    if (pending && !params.toolCall.kind && !params.toolCall.title && params.toolCall.rawInput == null) {
      // A path grant can extend beyond the workspace. It must not inherit
      // the ordinary file-edit shortcut or a remembered generic Edit rule.
      const pathGrant = params.options.some(option => option.optionId === 'allow_session_exact');
      const name = pending._meta?.tool_name;
      const title = typeof name === 'string' && name.startsWith('mcp__') ? name : pending.title;
      params = { ...params, toolCall: pathGrant
        ? { toolCallId: pending.toolCallId, title: 'Vibe path access ' + pending.toolCallId, rawInput: pending.rawInput }
        : { ...pending, title } };
    }
    const providerToolName = deriveGrokProviderToolName(params.toolCall);
    const hostToolName = deriveHostToolName(providerToolName, params.toolCall.kind);
    const nativeName = 'name' in params.toolCall ? params.toolCall.name : undefined;
    const toolName = this.agent.normalizeToolName?.(
      hostToolName, turn?.mcpNames ?? [], params.toolCall.rawInput, nativeName,
    ) ?? hostToolName;
    const rawInput = normalizeArguments(params.toolCall.rawInput);
    const normalizedInput = rawInput && this.agent.normalizeToolInput?.(rawInput);

    turn?.queue.push({
      type: 'raw_event',
      metadata: {
        rawEvent: {
          type: 'session/request_permission',
          sessionId: params.sessionId,
          request: params,
        },
      },
    });
    turn?.queue.push({
      type: 'tool_call',
      toolCall: {
        id: params.toolCall.toolCallId,
        name: toolName,
        arguments: normalizedInput ?? rawInput,
      },
      metadata: {
        rawEvent: {
          type: 'session/request_permission_preview',
          sessionId: params.sessionId,
          toolCall: params.toolCall,
        },
      },
    });

    if (!turn || !this.onPermissionRequest) {
      return { outcome: { outcome: 'cancelled' } };
    }

    const decision = await this.onPermissionRequest({
      builtinCore: turn.builtinCore,
      requestId: params.toolCall.toolCallId,
      sessionId: params.sessionId,
      nimbalystSessionId: turn.nimbalystSessionId,
      workspacePath: turn.workspacePath,
      permissionsPath: turn.permissionsPath,
      toolName,
      providerToolName,
      toolTitle: params.toolCall.title ?? toolName,
      toolKind: params.toolCall.kind,
      toolInput: normalizedInput ?? params.toolCall.rawInput,
      toolCall: params.toolCall,
      options: params.options,
      signal: turn.signal,
    });
    const selected = selectPermissionOption(params.options, decision);
    return selected
      ? { outcome: { outcome: 'selected', optionId: selected.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  private async handleExtensionMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.platform !== PLATFORM || method !== '_x.ai/ask_user_question') {
      throw RequestError.methodNotFound(method);
    }

    const request = params as GrokAskUserQuestionRequest;
    const turn = this.activeTurns.get(request.sessionId);
    turn?.queue.push({
      type: 'raw_event',
      metadata: {
        rawEvent: {
          type: '_x.ai/ask_user_question',
          sessionId: request.sessionId,
          request,
        },
      },
    });

    if (!this.onAskUserQuestion) {
      return {
        outcome: 'cancelled',
        answers: {},
        partial_answers: false,
      } satisfies GrokAskUserQuestionResponse;
    }
    return this.onAskUserQuestion({
      ...request,
      nimbalystSessionId: turn?.nimbalystSessionId,
      workspacePath: turn?.workspacePath,
      signal: turn?.signal,
    });
  }

  private handleExtensionNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    const turn = sessionId ? this.activeTurns.get(sessionId) : undefined;
    turn?.queue.push({
      type: 'raw_event',
      metadata: {
        rawEvent: { type: method, sessionId, notification: params },
      },
    });
    // Grok 1.0.5 sends `_x.ai/mcp/servers_updated` during session setup. It is
    // informational; accepting it prevents an otherwise noisy method-not-found
    // response while ACP's session/new or session/load remains authoritative.
  }

  /** The turn running for an ACP session id, or the only running turn when the id is unknown. */
  protected activeTurnForProviderSession(sessionId: string | undefined) {
    const turns = [...this.activeTurns.values()];
    const turn = (sessionId ? this.activeTurns.get(sessionId) : undefined) ?? (turns.length === 1 ? turns[0] : undefined);
    return turn && !turn.signal.aborted && !turn.interruptionError ? turn : undefined;
  }

  protected activeTurnForSession(sessionId: string) {
    const turn = [...this.activeTurns.values()].find(active => active.nimbalystSessionId === sessionId);
    return turn && !turn.signal.aborted && !turn.interruptionError ? turn : undefined;
  }

  protected async requestActiveTurnExtension(sessionId: string, method: string, params: Record<string, unknown>) {
    const turn = this.activeTurnForSession(sessionId);
    if (!turn || !this.connection) return undefined;
    return this.connection.extMethod(method, { ...params, sessionId: turn.sessionId });
  }

  protected sessionRequestMeta(_options: SessionOptions): Record<string, unknown> | undefined {
    return undefined;
  }

  protected deliversNativeSystemPrompt(_options: SessionOptions): boolean {
    return false;
  }

  protected hasDeliveredNativeSystemPrompt(sessionId?: string): boolean {
    return sessionId !== undefined && this.sessionStates.get(sessionId)?.nativeSystemPrompt !== undefined;
  }

  protected supportsMultimodalAttachmentResources(): boolean {
    return false;
  }

  protected promptContextResources(_message: ProtocolMessage): Array<{ uri: string; text: string }> {
    return [];
  }

  protected systemPromptResource(options: SessionOptions, _sessionId?: string): string | undefined {
    return options.systemPrompt;
  }

  protected async buildPromptBlocks(
    message: ProtocolMessage,
    systemPrompt?: string,
    contextResources: ReadonlyArray<{ uri: string; text: string }> = [],
  ): Promise<ContentBlock[]> {
    const prompt: ContentBlock[] = [];
    if (systemPrompt) {
      prompt.push({
        type: 'resource',
        resource: {
          uri: 'nimbalyst://system-instructions',
          text: systemPrompt,
          mimeType: 'text/plain',
        },
      });
    }
    for (const resource of contextResources) {
      prompt.push({
        type: 'resource',
        resource: {
          uri: resource.uri,
          text: resource.text,
          mimeType: 'text/plain',
        },
      });
    }
    prompt.push({ type: 'text', text: message.content });
    if (this.agent.supportsAttachments) {
      prompt.push(...await buildAcpAttachmentBlocks(message.attachments, {
        supportsMultimodalResources: this.supportsMultimodalAttachmentResources(),
      }));
    }
    return prompt;
  }

  private async cancelPrompt(sessionId: string): Promise<void> {
    if (!this.connection) return;
    const turn = this.activeTurns.get(sessionId);
    const child = this.childProcess;
    if (turn && child && !turn.cancelDeadline) {
      turn.cancelDeadline = setTimeout(() => {
        if (this.activeTurns.get(sessionId) === turn && this.childProcess === child) {
          // The stream can close before Node delivers the exit event. A
          // follow-up must never reuse the connection during that gap.
          if (child.kill('SIGKILL')) {
            this.connection = null;
            this.initializationPromise = null;
            this.sessionStates.clear();
          }
        }
      }, 10_000);
      turn.cancelDeadline.unref?.();
    }
    const payload: CancelNotification = { sessionId };
    try {
      await this.connection.cancel(payload);
    } catch {
      // Best-effort cancellation only.
    }
  }

  private formatError(error: unknown): string {
    return this.agent.formatError(error);
  }
}

export class GrokACPProtocol extends AcpStdioAgentProtocol {
  constructor(deps?: GrokACPProtocolDeps) {
    super({
      platform: PLATFORM,
      displayName: 'Grok',
      command: 'grok',
      args: DEFAULT_ARGS,
      mapUpdate: (update, workspacePath) => mapGrokAcpSessionUpdate(update, workspacePath, path.resolve),
      getUsage: normalizeGrokAcpUsage,
      formatError: formatGrokError,
    }, deps);
  }

  setGrokPath(executablePath: string): void {
    this.setExecutablePath(executablePath);
  }
}

function formatGrokError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    if (isMissingAgentStdioSubcommand(message)) {
      return 'This version of the Grok CLI does not support `grok agent stdio`, '
        + 'which Nimbalyst needs to talk to it. Upgrade Grok, then try again:\n\n'
        + '  curl -fsSL https://x.ai/cli/install.sh | bash';
    }
    if (/not authenticated|not logged in|unauthorized|sign in/i.test(message)) {
      return 'Grok is not signed in. Run `grok login` in your terminal, then try again.';
    }
    if (/ENOENT|spawn/i.test(message)) {
      return 'The Grok CLI was not found. Install it, then run `grok login` to authenticate.';
    }
    return message;
}

export function convertGrokMcpServers(
  mcpServers?: Record<string, MCPServerConfig>,
  supportsSse = true,
  workspacePath?: string,
): McpServer[] {
  if (!mcpServers) return [];

  const converted: McpServer[] = [];
  for (const [name, config] of Object.entries(mcpServers)) {
    const record = config as Record<string, unknown>;
    const url = typeof record.url === 'string' ? record.url : undefined;
    if (url) {
      const transport = String(record.type ?? record.transport ?? 'http').toLowerCase();
      if (transport === 'sse' && !supportsSse) continue;
      const headers = Object.entries(
        (record.headers ?? record.http_headers ?? {}) as Record<string, string>,
      ).map(([headerName, value]) => ({ name: headerName, value }));
      converted.push({
        type: transport === 'sse' ? 'sse' : 'http',
        name,
        url,
        headers,
      } as McpServer);
      continue;
    }

    if (typeof config.command !== 'string' || !config.command) continue;
    converted.push({
      name,
      ...launchInDirectory(config.command, config.args ?? [], stdioServerCwd(record, workspacePath)),
      env: Object.entries(config.env ?? {})
        .filter(([, value]) => typeof value === 'string')
        .map(([envName, value]) => ({ name: envName, value })),
    });
  }
  return converted;
}

function deriveGrokProviderToolName(toolCall: ToolCallUpdate): string {
  const meta = toolCall._meta?.['x.ai/tool'];
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    const name = (meta as Record<string, unknown>).name;
    if (typeof name === 'string' && name) return name;
  }
  const rawInput = toolCall.rawInput;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const variant = (rawInput as Record<string, unknown>).variant;
    if (variant === 'Bash') return 'run_terminal_command';
    if (variant === 'SearchReplace') return 'search_replace';
    if (variant === 'Write') return 'write';
  }
  return toolCall.title?.trim() || toolCall.kind || 'unknown';
}

function deriveHostToolName(providerToolName: string, kind?: string | null): string {
  switch (providerToolName) {
    case 'run_terminal_command':
      return 'Bash';
    case 'search_replace':
      return 'Edit';
    case 'write':
      return 'Write';
  }
  switch (kind) {
    case 'execute':
      return 'Bash';
    case 'edit':
      return 'Edit';
    case 'read':
      return 'Read';
    case 'search':
      return 'Grep';
    case 'fetch':
      return 'WebFetch';
    default:
      return providerToolName;
  }
}

function normalizeArguments(rawInput: unknown): Record<string, unknown> | undefined {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>;
  }
  return rawInput === undefined ? undefined : { value: rawInput };
}

function selectPermissionOption(
  options: PermissionOption[],
  decision: GrokACPPermissionDecision,
): PermissionOption | undefined {
  const preferredKinds = decision.decision === 'allow'
    ? (decision.scope === 'once' ? ['allow_once', 'allow_always'] : ['allow_always', 'allow_once'])
    : (decision.scope === 'once' ? ['reject_once', 'reject_always'] : ['reject_always', 'reject_once']);
  for (const kind of preferredKinds) {
    const option = options.find((candidate) => candidate.kind === kind);
    if (option) return option;
  }
  return undefined;
}

/**
 * Does this failure mean the installed Grok predates `grok agent stdio`?
 *
 * Detection passes `isInstalled()` — `--version` succeeds on the old CLI — so
 * without this the user gets an opaque init failure with clap's usage text
 * stapled to it. clap prints `error: unrecognized subcommand '<name>'`; the
 * stderr tail rides along on the protocol's own exit error.
 */
export function isMissingAgentStdioSubcommand(message: string): boolean {
  return /unrecognized subcommand|invalid subcommand|unexpected argument/i.test(message)
    && /\bstdio\b|\bagent\b/i.test(message);
}

/** Strip the host's `grok-build:` namespace from a stored model id. */
export function bareGrokModelId(modelId: string): string {
  const separator = modelId.indexOf(':');
  return separator === -1 ? modelId : modelId.slice(separator + 1);
}

/**
 * Token counts for one completed prompt.
 *
 * Grok 1.0.5 does not populate ACP's standard `response.usage`; it reports
 * `response._meta` with its own field names instead, so reading only the
 * standard shape leaves the context chip empty for every ACP grok turn.
 *
 * Cache semantics match `normalizeGrokUsage` in `GrokBuildRecordMapper`, where
 * cached reads count as input — billing fresh input alone understated a real
 * turn by ~15x. The `_meta` shape differs from the `-p` shape in that
 * `inputTokens` ALREADY includes `cachedReadTokens` (observed: 14697 input of
 * which 14592 cached), so folding again would double-count. `totalTokens` is
 * Grok's own running session total and is reported verbatim rather than
 * recomputed — the sum of this turn's parts is a different number.
 */
export function normalizeGrokAcpUsage(response: PromptResponse): ProtocolEvent['usage'] | undefined {
  const standard = response.usage as Usage | null | undefined;
  if (standard) {
    return {
      input_tokens: standard.inputTokens,
      output_tokens: standard.outputTokens,
      total_tokens: standard.totalTokens,
    };
  }

  const meta = response._meta as Record<string, unknown> | null | undefined;
  if (!meta) return undefined;
  const inputTokens = finiteNumber(meta.inputTokens);
  const outputTokens = finiteNumber(meta.outputTokens);
  const totalTokens = finiteNumber(meta.totalTokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }

  const input = inputTokens ?? Math.max(finiteNumber(meta.cachedReadTokens) ?? 0, 0);
  const output = outputTokens ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: totalTokens ?? input + output,
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

async function resolveGrokCwd(workspacePath: string): Promise<string> {
  try {
    // The legacy `grok -p` path persists sessions under the real path. Passing
    // an unresolved macOS `/tmp` or `/var` alias to ACP makes the same UUID look
    // absent even though its history exists under `/private/...`.
    return await fs.realpath(workspacePath);
  } catch {
    return path.resolve(workspacePath);
  }
}
