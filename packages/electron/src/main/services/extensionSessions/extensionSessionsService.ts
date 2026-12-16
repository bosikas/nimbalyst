/**
 * Host side of `ctx.services.sessions` for extension backend modules.
 *
 * Every op runs under a scope the HOST derives from the calling module's
 * runtime (its extension id and bound workspace). Nothing a module sends can
 * widen that scope: owner extension ids are stamped here, and every op that
 * names a session first proves the session is owned by the calling extension
 * in the calling workspace. `wake` instead accepts a host-issued single-use
 * callback token, without granting ownership or read access.
 *
 * This module also feeds owned-session settles (completed / error / waiting /
 * interrupted) to the owning module through an event sink the privileged host
 * registers, so it never imports the host (which imports this module).
 */
import { randomUUID } from 'crypto';
import { stat } from 'node:fs/promises';
import { sessionPolicyPatch } from '@nimbalyst/runtime/ai/sessionPolicy';
import { resolve } from 'node:path';
import { snapshotSessionInstructions } from '../sessionInstructions';
import { isStartupPreviewProvider, STARTUP_PREVIEW_PROVIDERS } from '../StartupPromptPreview';
import { getStartupPromptPreviewer } from '../startupPromptPreviewer';
import type { StartupPromptPreview } from '@nimbalyst/runtime/ai/startupPromptSections';
import { createWorktreeStore } from '../WorktreeStore';
import { deliverSessionWake, revokeSessionWakeGrant } from './sessionWakeGrants';
import type {
  CreateOwnedSessionOptions,
  CreateOwnedWorkstreamOptions,
  NotifyUserOptions,
  OwnedSessionResult,
  OwnedSessionSettleOutcome,
  OwnedSessionSettledEvent,
  OwnedSessionStatus,
  OwnedSessionStatusResult,
  OwnedSessionSummary,
  OwnedSessionUsage,
  OwnedUsageReport,
  SessionOwner,
} from '@nimbalyst/extension-sdk';
import type { PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import { ModelIdentifier } from '@nimbalyst/runtime/ai/server/types';
import { assertProviderCanRun } from '@nimbalyst/runtime/ai/server/providerRetirement';
import { EFFORT_LEVELS, clampEffortLevel } from '@nimbalyst/runtime/ai/server/effortLevels';
import { providerAppliesSessionDirective } from '@nimbalyst/runtime/ai/server/agentCapabilities';
import { GUIDANCE_PROFILES, isGuidanceProfile } from '@nimbalyst/runtime/ai/builtInGuidance';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { canonicalJson, setClaimOnlyGateLoader, type ClaimOnlyGate } from '@nimbalyst/runtime/ai/server/permissions/claimOnlyGate';
import { AWM_EXTENSION_ID, claimToolNamesFor } from '../../extensions/awmClaimReceipts';
import { database } from '../../database/PGLiteDatabaseWorker';
import { dispatchMetaAgentTool } from '../../mcp/metaAgentServer';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';
import { toMillis } from '../../utils/timestampUtils';
import { broadcastSessionCreated } from '../session/broadcastSessionCreated';
import {
  CLAIM_ONLY_KEY,
  OWNER_METADATA_KEY,
  OWNER_METADATA_MERGE_SQL,
  SESSION_DIRECTIVE_KEY,
  SESSION_OWNER_KEY,
  readOwnerMetadata,
  readSessionOwner,
} from './sessionOwnership';

export interface ExtensionSessionScope {
  extensionId: string;
  workspacePath: string;
}

/** The slice of AIService this service drives. Injected at startup. */
export interface ExtensionSessionsQueue {
  interruptCurrentTurn(sessionId: string): Promise<{ success: boolean; error?: string; deferred?: 'commit-in-flight' }>;
  queuePromptForSession(
    sessionId: string,
    prompt: string,
    attachments?: unknown[],
    documentContext?: { promptProvenance: PromptProvenance }
  ): Promise<{ id: string }>;
  triggerQueuedPromptProcessingForSession(
    sessionId: string,
    workspacePath: string,
    reason: 'meta-agent'
  ): Promise<boolean>;
}

/** Delivery target for owned-session settles. Registered by the privileged host. */
export interface OwnedSessionEventSink {
  /** False when no running module holds `ai-sessions`; the settle lookup is skipped. */
  hasListeners(): boolean;
  emit(extensionId: string, workspacePath: string, event: OwnedSessionSettledEvent): void;
}

let queue: ExtensionSessionsQueue | null = null;
let sink: OwnedSessionEventSink | null = null;
let unsubscribeSettles: (() => void) | null = null;

export function setOwnedSessionEventSink(next: OwnedSessionEventSink | null): void {
  sink = next;
}

/**
 * Wire the prompt queue and start feeding settles to owners. Idempotent;
 * called from MetaAgentService.start, which already owns the AIService handle.
 */
export function startExtensionSessionService(nextQueue: ExtensionSessionsQueue): void {
  queue = nextQueue;
  setClaimOnlyGateLoader(loadClaimOnlyGate);
  void restoreClaimOnlyGates();
  unsubscribeSettles?.();
  unsubscribeSettles = getSessionStateManager().subscribe((event, queuedPromptId) => {
    if (event.type === 'session:started' || event.type === 'session:streaming') {
      lastSettle.delete(event.sessionId);
      return;
    }
    const outcome = SETTLE_OUTCOMES[event.type as keyof typeof SETTLE_OUTCOMES];
    if (!outcome) return;
    // Decided synchronously, in event order, before any await: a failed queued
    // turn emits `session:error` and then the chain cleanup's endSession emits
    // `session:completed`. That completed describes the same failed turn, so it
    // is dropped until the session runs again. Repeats of one outcome collapse.
    const previous = lastSettle.get(event.sessionId);
    if (previous === outcome || (previous === 'error' && outcome === 'completed')) return;
    lastSettle.set(event.sessionId, outcome);
    void deliverSettle(event.sessionId, outcome, queuedPromptId);
  }, { includeCompletionReceipt: true });
}

/** Last settle outcome per session since it last started running. Bounded by live sessions. */
const lastSettle = new Map<string, OwnedSessionSettleOutcome>();

const SETTLE_OUTCOMES = {
  'session:completed': 'completed',
  'session:error': 'error',
  'session:waiting': 'waiting',
  'session:interrupted': 'interrupted',
} as const satisfies Record<string, OwnedSessionSettleOutcome>;

async function deliverSettle(
  sessionId: string,
  outcome: OwnedSessionSettleOutcome,
  queuedPromptId?: string,
): Promise<void> {
  // The claim turn has ended: lift its gate before the owner hears the settle,
  // so the owner's next prompt runs as an ordinary turn.
  if (outcome !== 'waiting') await releaseClaimOnlyGate(sessionId, queuedPromptId);
  if (!sink?.hasListeners()) return;
  try {
    const session = await AISessionsRepository.get(sessionId);
    const owner = readSessionOwner(session?.metadata);
    if (!session?.workspacePath || !owner) return;
    // `session:completed` fires on every turn idle. A session with more queued
    // prompts is between turns, not settled (same rule as meta-agent updates).
    if (outcome === 'completed' && (await countPendingPrompts(sessionId)) > 0) return;
    sink?.emit(owner.extensionId, session.workspacePath, {
      sessionId,
      ...(queuedPromptId ? { queuedPromptId } : {}),
      ownerKey: owner.key,
      outcome,
      createdBySessionId: session.createdBySessionId ?? null,
      coordinatorSessionId: session.coordinatorSessionId ?? null,
      workstreamId: session.parentSessionId ?? null,
      at: Date.now(),
      tokenUsage: readUsage(session.metadata),
    });
  } catch (error) {
    // A lost settle is recoverable (the owner can poll listOwned); log it so a
    // silent gap in the feed is visible in main.log.
    console.error(`[extensionSessions] settle delivery failed for ${sessionId} (${outcome}):`, error);
  }
}

async function countPendingPrompts(sessionId: string): Promise<number> {
  const { rows } = await database.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM queued_prompts WHERE session_id = $1 AND status = 'pending'`,
    [sessionId]
  );
  return Number(rows[0]?.count ?? '0');
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>;

export async function dispatchExtensionSessionsOp(
  scope: ExtensionSessionScope,
  op: string,
  rawArgs: unknown
): Promise<unknown> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Args;
  switch (op) {
    case 'wake': {
      const prompt = requireString(args, 'prompt').trim();
      return deliverSessionWake(scope, requireString(args, 'token'), async sessionId => {
        const session = await AISessionsRepository.get(sessionId);
        if (!session || !sameWorkspaceIdentity(session.workspacePath, scope.workspacePath) || session.sessionType === 'workstream' || session.isArchived) {
          throw new Error('Wake target is unavailable in this workspace');
        }
        return enqueue(sessionId, session.worktreePath || session.workspacePath || scope.workspacePath, prompt);
      });
    }
    case 'revokeWake':
      revokeSessionWakeGrant(scope, requireString(args, 'token'));
      return;
    case 'create':
      return createOwnedSession(scope, args as unknown as CreateOwnedSessionOptions);
    case 'previewStartupPrompt':
      return previewStartupPrompt(scope, args);
    case 'createWorkstream':
      return createOwnedWorkstream(scope, args as unknown as CreateOwnedWorkstreamOptions);
    case 'interruptCurrentTurn': {
      const sessionId = requireString(args, 'sessionId');
      const { session } = await requireOwned(scope, sessionId);
      if (session.sessionType === 'workstream') throw new Error(`${sessionId} is a workstream container`);
      if (!queue) throw new Error('Extension session service is unavailable');
      return queue.interruptCurrentTurn(sessionId);
    }
    case 'sendPrompt':
      return sendPrompt(scope, requireString(args, 'sessionId'), requireString(args, 'prompt'));
    case 'sendClaimOnlyPrompt':
      return sendClaimOnlyPrompt(scope, requireString(args, 'sessionId'), args);
    case 'setAutoArchive':
      return setAutoArchive(scope, requireString(args, 'sessionId'), args.minutes);
    case 'getStatus':
      return getStatus(scope, requireString(args, 'sessionId'));
    case 'getResult':
      return getResult(scope, requireString(args, 'sessionId'));
    case 'listOwned':
      return listOwned(scope, optionalString(args, 'key'));
    case 'getUsage': {
      const since = Number(args.since);
      if (!Number.isFinite(since)) throw new Error('since (epoch ms) is required');
      return summarizeOwnedUsage(await queryOwnedRows(scope), { since, key: optionalString(args, 'key') });
    }
    case 'updateOwnerMetadata':
      return updateOwnerMetadata(scope, requireString(args, 'sessionId'), args.patch);
    case 'notifyUser':
      return notifyUser(scope, args as unknown as NotifyUserOptions);
    default:
      throw new Error(`Unknown sessions op: ${op}`);
  }
}

function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} is required`);
  return value;
}

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value ? value : undefined;
}

/** Load a session and prove the calling extension owns it in the calling workspace. */
async function requireOwned(scope: ExtensionSessionScope, sessionId: string) {
  const session = await AISessionsRepository.get(sessionId);
  const owner = readSessionOwner(session?.metadata);
  if (
    !session ||
    owner?.extensionId !== scope.extensionId ||
    !sameWorkspaceIdentity(session.workspacePath, scope.workspacePath)
  ) {
    throw new Error(`Session ${sessionId} is not owned by this extension in this workspace`);
  }
  return { session, owner };
}

function resolveModel(provider: string, model: string): string {
  const parsed = ModelIdentifier.tryParse(model);
  if (parsed) {
    if (parsed.provider !== provider) {
      throw new Error(`Model ${model} does not belong to provider ${provider}`);
    }
    return model;
  }
  const combined = `${provider}:${model}`;
  if (!ModelIdentifier.tryParse(combined)) throw new Error(`Invalid model: ${model}`);
  return combined;
}

function optionalNameList(args: Args, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry.trim())) {
    throw new Error(`${key} must be an array of non-empty strings`);
  }
  return [...new Set(value.map((entry: string) => entry.trim()))];
}

/**
 * Providers that enforce `permissions: 'read-only'`: the Codex sandbox (SDK and
 * ACP read-only mode, escalations denied) and OpenCode session deny rules.
 */
const READ_ONLY_PROVIDERS = new Set(['openai-codex', 'openai-codex-acp', 'opencode']);

/**
 * Startup limits for a lean, extension-owned session, written to the same
 * metadata keys spawn_session and the PR-review preset use. Absent options
 * write nothing, so the session keeps the default startup context.
 */
function startupLimits(args: Args, provider: string): Record<string, unknown> {
  const guidance = args.guidance;
  if (guidance !== undefined && !isGuidanceProfile(guidance)) {
    throw new Error(`guidance must be one of: ${GUIDANCE_PROFILES.join(', ')}`);
  }
  const permissions = args.permissions;
  if (permissions !== undefined && permissions !== 'read-only' && permissions !== 'workspace') {
    throw new Error('permissions must be "read-only" or "workspace"');
  }
  // Fail fast: read-only on a provider that never sandboxes would run with write access.
  if (permissions === 'read-only' && !READ_ONLY_PROVIDERS.has(provider)) {
    throw new Error(`Provider ${provider} cannot enforce read-only permissions; use one of ${[...READ_ONLY_PROVIDERS].join(', ')} or omit permissions`);
  }
  const mcpServers = optionalNameList(args, 'mcpServers');
  const startupSkills = optionalNameList(args, 'startupSkills');
  const skills = optionalNameList(args, 'skills');
  const skillAllowlist = startupSkills || skills ? [...new Set([...(startupSkills ?? []), ...(skills ?? [])])] : undefined;
  return {
    ...(guidance ? { guidanceProfile: guidance } : {}),
    ...(mcpServers ? { mcpServerAllowlist: mcpServers } : {}),
    ...(startupSkills ? { startupSkills } : {}),
    ...(skillAllowlist ? { skillAllowlist } : {}),
    ...(permissions ? { codexPermissions: permissions } : {}),
  };
}

function ownerFor(scope: ExtensionSessionScope, key: string, route: unknown): SessionOwner {
  // The extension id comes from the host scope, never from the module's args.
  return { extensionId: scope.extensionId, key, ...(route === true ? { routeChildUpdatesToOwner: true } : {}) };
}

/**
 * The startup prompt `create` with the same options would send, without
 * creating anything. Validates like `create` and resolves the instruction file
 * against the calling extension's workspace. Extension sessions are created
 * named, so the preview uses the assigned-name variant.
 */
async function previewStartupPrompt(scope: ExtensionSessionScope, args: Args): Promise<StartupPromptPreview> {
  const provider = requireString(args, 'provider');
  if (!isStartupPreviewProvider(provider)) {
    throw new Error(`previewStartupPrompt supports: ${STARTUP_PREVIEW_PROVIDERS.join(', ')}`);
  }
  const model = optionalString(args, 'model');
  if (model) assertProviderCanRun(provider, resolveModel(provider, model));
  const directive = optionalString(args, 'directive');
  if (directive && !providerAppliesSessionDirective(provider)) {
    throw new Error(`Provider ${provider} does not apply session directives; use an agent provider or omit directive`);
  }
  const { instructionSnapshot, skipDefaultInstructions } = await snapshotSessionInstructions(
    args as Parameters<typeof snapshotSessionInstructions>[0], scope.workspacePath, provider,
  );
  const limits = startupLimits(args, provider);
  return getStartupPromptPreviewer()({
    provider,
    workspacePath: scope.workspacePath,
    hasOutOfBandNaming: true,
    guidanceProfile: isGuidanceProfile(limits.guidanceProfile) ? limits.guidanceProfile : undefined,
    directive,
    instructionSnapshot,
    skipDefaultInstructions,
    readOnly: limits.codexPermissions === 'read-only',
  });
}

async function createOwnedSession(
  scope: ExtensionSessionScope,
  options: CreateOwnedSessionOptions
): Promise<{ sessionId: string; queuedPromptId: string | null }> {
  const args = options as unknown as Args;
  const ownerKey = requireString(args, 'ownerKey');
  const name = requireString(args, 'name').trim();
  const provider = requireString(args, 'provider');
  const model = resolveModel(provider, requireString(args, 'model'));
  assertProviderCanRun(provider, model);
  const directive = optionalString(args, 'directive');
  // Fail fast: a directive stored on a provider that never reads it is lost silently.
  if (directive && !providerAppliesSessionDirective(provider)) {
    throw new Error(`Provider ${provider} does not apply session directives; use an agent provider or omit directive`);
  }
  const instructionSelection = await snapshotSessionInstructions(options, scope.workspacePath, provider);
  const startupSelection = startupLimits(args, provider);

  let effortLevel: string | undefined;
  if (options.effortLevel) {
    const match = EFFORT_LEVELS.find((entry) => entry.key === options.effortLevel);
    if (!match) throw new Error(`Invalid effortLevel "${options.effortLevel}"`);
    effortLevel = clampEffortLevel(match.key, model);
  }

  const workstreamId = optionalString(args, 'workstreamId');
  if (workstreamId) {
    const { session } = await requireOwned(scope, workstreamId);
    if (session.sessionType !== 'workstream') throw new Error(`${workstreamId} is not a workstream`);
  }
  const createdBySessionId = optionalString(args, 'createdBySessionId');
  if (createdBySessionId) await requireOwned(scope, createdBySessionId);

  let worktree;
  if (options.cwd !== undefined) {
    const cwd = resolve(scope.workspacePath, requireString(args, 'cwd').trim());
    worktree = await createWorktreeStore(database).getByPath(cwd);
    if (!worktree || worktree.isArchived || !sameWorkspaceIdentity(worktree.projectPath, scope.workspacePath)
      || !(await stat(worktree.path).catch(() => null))?.isDirectory()) {
      throw new Error(`cwd must be an existing, active worktree in this workspace: ${cwd}`);
    }
  }

  const metadata: Record<string, unknown> = {
    [SESSION_OWNER_KEY]: ownerFor(scope, ownerKey, options.routeChildUpdatesToOwner),
    [OWNER_METADATA_KEY]: plainObject(options.ownerMetadata) ?? {},
    ...instructionSelection,
    ...startupSelection,
    ...sessionPolicyPatch({ autoArchiveAfterMinutes: options.autoArchiveAfterMinutes, generateSummary: options.generateSummary }),
    ...(directive ? { [SESSION_DIRECTIVE_KEY]: directive } : {}),
    ...(effortLevel ? { effortLevel } : {}),
  };

  const sessionId = randomUUID();
  // Persist the owner and startup instructions before the first turn can run.
  await AISessionsRepository.create({
    id: sessionId,
    provider,
    model,
    title: name,
    workspaceId: scope.workspacePath,
    worktreeId: worktree?.id,
    sessionType: 'session',
    agentRole: 'standard',
    createdBySessionId: createdBySessionId ?? null,
    parentSessionId: workstreamId ?? null,
    hasBeenNamed: true,
    metadata,
  } as Parameters<typeof AISessionsRepository.create>[0]);
  broadcastSessionCreated({
    workspacePath: scope.workspacePath, sessionId, parentSessionId: workstreamId, worktreeId: worktree?.id,
  });

  const prompt = options.prompt?.trim();
  if (!prompt) return { sessionId, queuedPromptId: null };
  const { queuedPromptId } = await enqueue(sessionId, worktree?.path ?? scope.workspacePath, prompt);
  return { sessionId, queuedPromptId };
}

async function createOwnedWorkstream(
  scope: ExtensionSessionScope,
  options: CreateOwnedWorkstreamOptions
): Promise<{ workstreamId: string }> {
  const args = options as unknown as Args;
  const ownerKey = requireString(args, 'ownerKey');
  const name = requireString(args, 'name').trim();
  const workstreamId = randomUUID();
  await AISessionsRepository.create({
    id: workstreamId,
    provider: optionalString(args, 'provider') ?? 'claude-code',
    title: name,
    workspaceId: scope.workspacePath,
    sessionType: 'workstream',
    hasBeenNamed: true,
    metadata: {
      isWorkstreamRoot: true,
      [SESSION_OWNER_KEY]: ownerFor(scope, ownerKey, false),
      [OWNER_METADATA_KEY]: plainObject(options.ownerMetadata) ?? {},
    },
  } as Parameters<typeof AISessionsRepository.create>[0]);
  broadcastSessionCreated({ workspacePath: scope.workspacePath, sessionId: workstreamId });
  return { workstreamId };
}

async function enqueue(sessionId: string, workspacePath: string, prompt: string) {
  if (!queue) throw new Error('Extension session service is not started');
  const queued = await queue.queuePromptForSession(sessionId, prompt, undefined, {
    promptProvenance: { actor: 'system', origin: 'automation' },
  });
  await queue.triggerQueuedPromptProcessingForSession(sessionId, workspacePath, 'meta-agent');
  return { queuedPromptId: queued.id };
}

async function sendPrompt(scope: ExtensionSessionScope, sessionId: string, prompt: string) {
  const { session } = await requireOwned(scope, sessionId);
  assertProviderCanRun(session.provider, session.model);
  if (session.sessionType === 'workstream') throw new Error(`${sessionId} is a workstream container`);
  if (gates.has(sessionId) || session.metadata?.[CLAIM_ONLY_KEY] != null) throw new Error(`${sessionId} is in a claim-only turn`);
  return enqueue(sessionId, session.worktreePath || session.workspacePath || scope.workspacePath, prompt.trim());
}

// ---------------------------------------------------------------------------
// Claim-only turns (AWM T4, SPEC 4.1)
// ---------------------------------------------------------------------------

/** Providers whose turns run the runtime PreToolUse hook that enforces the gate. */
const CLAIM_ONLY_PROVIDERS = new Set(['claude-code']);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

type StoredGate = { tool: string; argsJson: string; requestId: string; queuedPromptId?: string };

/**
 * Active gates by session. Normal operation reads only this map, so the
 * per-tool check and the settle path add no DB read. A restart restores it
 * from session metadata (restoreClaimOnlyGates); until that has succeeded the
 * stored row is read per call. A malformed stored gate denies every tool.
 */
const gates = new Map<string, StoredGate | 'malformed'>();
let gatesRestored = false;
let restoring: Set<string> | null = null;
/** A claim settle seen before its queued prompt id was recorded: session -> id. */
const earlySettles = new Map<string, string>();

const CLAIM_ONLY_ACQUIRE_SQL = `UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb
  WHERE id = $2 AND (metadata IS NULL OR metadata->>'${CLAIM_ONLY_KEY}' IS NULL)
    AND COALESCE(status, 'idle') IN ('idle', 'error', 'interrupted')
    AND NOT EXISTS (SELECT 1 FROM queued_prompts q WHERE q.session_id = ai_sessions.id AND q.status = 'pending')
  RETURNING id`;
const CLAIM_ONLY_RECORD_SQL = `UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb
  WHERE id = $2 AND metadata->'${CLAIM_ONLY_KEY}'->>'requestId' = $3 RETURNING id`;
const CLAIM_ONLY_RELEASE_SQL = `UPDATE ai_sessions SET metadata = metadata - '${CLAIM_ONLY_KEY}'
  WHERE id = $1 AND metadata->'${CLAIM_ONLY_KEY}'->>'queuedPromptId' = $2 RETURNING id`;
const CLAIM_ONLY_ACTIVE_SQL = `SELECT id, metadata FROM ai_sessions WHERE metadata->>'${CLAIM_ONLY_KEY}' IS NOT NULL`;

function parseGate(raw: unknown): StoredGate | 'malformed' | null {
  if (raw == null) return null;
  if (!isPlainObject(raw) || typeof raw.tool !== 'string' || typeof raw.argsJson !== 'string' ||
      typeof raw.requestId !== 'string' || (raw.queuedPromptId !== undefined && typeof raw.queuedPromptId !== 'string')) {
    return 'malformed';
  }
  return { tool: raw.tool, argsJson: raw.argsJson, requestId: raw.requestId,
    ...(raw.queuedPromptId ? { queuedPromptId: raw.queuedPromptId } : {}) };
}

const metadataOf = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown> | null;

/** Restore active gates from session metadata (host start). On failure the stored row stays authoritative per call. */
export async function restoreClaimOnlyGates(): Promise<void> {
  const released = (restoring = new Set());
  try {
    const { rows } = await database.query<{ id: string; metadata: unknown }>(CLAIM_ONLY_ACTIVE_SQL);
    for (const row of rows) {
      const gate = parseGate(metadataOf(row.metadata)?.[CLAIM_ONLY_KEY]);
      // Gates set or lifted in this process while the read ran are newer than its rows.
      if (gate && !gates.has(row.id) && !(gate !== 'malformed' && released.has(gate.requestId))) gates.set(row.id, gate);
    }
    gatesRestored = true;
  } catch (error) {
    console.error('[extensionSessions] claim-only gates not restored; reading them per call:', error);
  } finally {
    if (restoring === released) restoring = null;
  }
}

async function currentGate(sessionId: string): Promise<StoredGate | 'malformed' | null> {
  if (gatesRestored) return gates.get(sessionId) ?? null;
  return parseGate((await AISessionsRepository.get(sessionId))?.metadata?.[CLAIM_ONLY_KEY]);
}

/** The gate the runtime hook enforces; a malformed gate throws, which denies every tool. */
async function loadClaimOnlyGate(sessionId: string): Promise<ClaimOnlyGate | null> {
  const gate = await currentGate(sessionId);
  if (gate === null) return null;
  if (gate === 'malformed') throw new Error('Malformed claim-only gate');
  return { tool: gate.tool, args: JSON.parse(gate.argsJson) };
}

/**
 * One prompt to an idle AWM writer under a claim-only gate: until that turn
 * settles, the session may call only the bound conditional claim alias with
 * exactly the bound arguments; every edit, command and other tool is denied.
 * The gate is acquired atomically (idle, nothing queued, no gate) before the
 * prompt is queued, and lifted only by the settle of that exact queued prompt.
 * A failed or ambiguous enqueue keeps the gate. Providers without the
 * enforcing hook are refused.
 */
async function sendClaimOnlyPrompt(scope: ExtensionSessionScope, sessionId: string, args: Args) {
  if (scope.extensionId !== AWM_EXTENSION_ID) throw new Error('Claim-only prompts are limited to AWM');
  const { session, owner } = await requireOwned(scope, sessionId);
  assertProviderCanRun(session.provider, session.model);
  if (session.sessionType === 'workstream') throw new Error(`${sessionId} is a workstream container`);
  if (!CLAIM_ONLY_PROVIDERS.has(String(session.provider))) {
    throw new Error(`Provider ${session.provider} cannot enforce a claim-only turn`);
  }
  const tool = requireString(args, 'tool');
  const prompt = requireString(args, 'prompt').trim();
  if (!isPlainObject(args.args)) throw new Error('args must be a plain object');
  const workspacePath = session.workspacePath || scope.workspacePath;
  if (!claimToolNamesFor(workspacePath, owner.extensionId).includes(tool)) {
    throw new Error(`${tool} is not a conditional claim tool this session can call`);
  }
  // Arguments are stored as canonical JSON text so no dialect merge rewrites them.
  const gate: StoredGate = { tool, argsJson: canonicalJson(args.args), requestId: randomUUID() };
  const acquired = await database.query(CLAIM_ONLY_ACQUIRE_SQL, [JSON.stringify({ [CLAIM_ONLY_KEY]: gate }), sessionId]);
  if (acquired.rows?.length !== 1) throw new Error(`${sessionId} is not idle or is already in a claim-only turn`);
  gates.set(sessionId, gate);
  let queuedPromptId: unknown;
  try {
    queuedPromptId = (await enqueue(sessionId, session.worktreePath || workspacePath, prompt)).queuedPromptId;
  } catch (error) {
    throw new Error(`Claim prompt enqueue failed; the claim-only gate stays: ${error instanceof Error ? error.message : error}`);
  }
  if (typeof queuedPromptId !== 'string' || !queuedPromptId) {
    throw new Error('Claim prompt has no queued prompt id; the claim-only gate stays');
  }
  const bound = { ...gate, queuedPromptId };
  const recorded = await database.query(CLAIM_ONLY_RECORD_SQL,
    [JSON.stringify({ [CLAIM_ONLY_KEY]: bound }), sessionId, gate.requestId]);
  if (recorded.rows?.length !== 1) throw new Error('Claim prompt id was not recorded; the claim-only gate stays');
  gates.set(sessionId, bound);
  const early = earlySettles.get(sessionId);
  earlySettles.delete(sessionId);
  if (early === queuedPromptId) await releaseClaimOnlyGate(sessionId, early);
  return { queuedPromptId };
}

/** Lift a gate only on the settle of its own queued claim prompt. */
async function releaseClaimOnlyGate(sessionId: string, queuedPromptId?: string): Promise<void> {
  if (!queuedPromptId) return;
  try {
    const gate = await currentGate(sessionId);
    if (!gate || gate === 'malformed') return;
    if (!gate.queuedPromptId) {
      // The turn may settle before its id is recorded; sendClaimOnlyPrompt checks this.
      earlySettles.set(sessionId, queuedPromptId);
      return;
    }
    if (gate.queuedPromptId !== queuedPromptId) return;
    await database.query(CLAIM_ONLY_RELEASE_SQL, [sessionId, queuedPromptId]);
    restoring?.add(gate.requestId);
    gates.delete(sessionId);
  } catch (error) {
    // A gate left in place only denies tools; the owner sees the stuck turn.
    console.error(`[extensionSessions] claim-only gate release failed for ${sessionId}:`, error);
  }
}

async function getStatus(scope: ExtensionSessionScope, sessionId: string): Promise<OwnedSessionStatusResult> {
  const { session } = await requireOwned(scope, sessionId);
  const { rows } = await database.query<{ status: string | null; last_activity: unknown; updated_at: unknown; queued: string }>(
    `SELECT s.status, s.last_activity, s.updated_at,
            (SELECT COUNT(*) FROM queued_prompts q WHERE q.session_id = s.id AND q.status = 'pending')::text AS queued
       FROM ai_sessions s WHERE s.id = $1`,
    [sessionId]
  );
  const row = rows[0];
  return {
    sessionId,
    coordinatorSessionId: session.coordinatorSessionId ?? null,
    status: (row?.status || 'idle') as OwnedSessionStatus,
    title: session.title || 'Untitled Session',
    lastActivity: toMillis(row?.last_activity),
    updatedAt: toMillis(row?.updated_at),
    hasPendingPrompt: (session.metadata as Args | undefined)?.hasPendingPrompt === true,
    queuedPromptCount: Number(row?.queued ?? '0'),
  };
}

async function getResult(scope: ExtensionSessionScope, sessionId: string): Promise<OwnedSessionResult> {
  const { session } = await requireOwned(scope, sessionId);
  // Same extraction get_session_result gives an orchestrating agent.
  const data = JSON.parse(
    await dispatchMetaAgentTool('get_session_result', sessionId, scope.workspacePath, {
      sessionId,
      includeFullResponse: true,
    })
  ) as Args;
  const context = (plainObject((session.metadata as Args | undefined)?.tokenUsage) ?? {}).currentContext as
    | { tokens?: number; contextWindow?: number }
    | undefined;
  const pending = plainObject(data.pendingPrompt);
  return {
    sessionId,
    status: ((data.status as string) || 'idle') as OwnedSessionStatus,
    lastResponse: (data.fullResponse as string | null) ?? (data.lastResponse as string | null) ?? null,
    errorMessage: (data.errorMessage as string | null) ?? null,
    contextFill:
      context && typeof context.tokens === 'number' && typeof context.contextWindow === 'number'
        ? { tokens: context.tokens, contextWindow: context.contextWindow }
        : null,
    pendingPrompt: pending
      ? { promptId: String(pending.promptId ?? ''), promptType: String(pending.promptType ?? '') }
      : null,
    editedFiles: Array.isArray(data.editedFiles) ? (data.editedFiles as string[]) : [],
  };
}

// ---------------------------------------------------------------------------
// Roster and usage
// ---------------------------------------------------------------------------

/**
 * Every session one extension owns, in any workspace. The workspace match is
 * done in JS with `sameWorkspaceIdentity` (a project can be stored under
 * another spelling of the module's path, #1551), and archived rows are kept so
 * usage survives archiving; the roster drops them. `->`/`->>` behave the same
 * on PGLite and SQLite (>= 3.38) for a text comparison; the whole metadata
 * column is selected and parsed in JS because a sub-extracted object would come
 * back parsed on PGLite and as text on SQLite.
 */
export const OWNED_SESSIONS_SQL = `SELECT s.id, s.workspace_id, s.title, s.session_type, s.status, s.parent_session_id,
       s.created_by_session_id, s.is_archived, s.created_at, s.updated_at, s.last_activity, s.metadata
  FROM ai_sessions s
 WHERE s.metadata->'sessionOwner'->>'extensionId' = $1
 ORDER BY s.created_at DESC`;

interface OwnedRow {
  sessionId: string;
  key: string;
  archived: boolean;
  lastActivity: number;
  metadata: unknown;
  row: Record<string, unknown>;
}

async function queryOwnedRows(scope: ExtensionSessionScope): Promise<OwnedRow[]> {
  const { rows } = await database.query<Record<string, unknown>>(OWNED_SESSIONS_SQL, [scope.extensionId]);
  const inWorkspace = new Map<string, boolean>();
  const out: OwnedRow[] = [];
  for (const row of rows) {
    const owner = readSessionOwner(row.metadata);
    if (!owner || owner.extensionId !== scope.extensionId) continue;
    const ws = String(row.workspace_id ?? '');
    if (!inWorkspace.has(ws)) inWorkspace.set(ws, sameWorkspaceIdentity(ws, scope.workspacePath));
    if (!inWorkspace.get(ws)) continue;
    out.push({
      sessionId: String(row.id),
      key: owner.key,
      // 1/0 on SQLite, true/false on PGLite.
      archived: row.is_archived === true || row.is_archived === 1,
      lastActivity: Math.max(toMillis(row.last_activity) ?? 0, toMillis(row.updated_at) ?? 0),
      metadata: row.metadata,
      row,
    });
  }
  return out;
}

async function listOwned(scope: ExtensionSessionScope, key?: string): Promise<OwnedSessionSummary[]> {
  const owned = (await queryOwnedRows(scope)).filter((r) => !r.archived && (!key || r.key === key));
  if (owned.length === 0) return [];
  // One grouped count for the whole roster, not one query per session. Rows
  // for this extension's sessions in other workspaces are simply not looked up.
  const { rows: counts } = await database.query<{ session_id: string; count: string }>(
    `SELECT q.session_id, COUNT(*)::text AS count
       FROM queued_prompts q JOIN ai_sessions s ON s.id = q.session_id
      WHERE q.status = 'pending'
        AND s.metadata->'sessionOwner'->>'extensionId' = $1
      GROUP BY q.session_id`,
    [scope.extensionId]
  );
  const queued = new Map(counts.map((c) => [c.session_id, Number(c.count)]));
  return owned.map(({ sessionId, key: ownerKey, metadata, row }) => {
    const md = plainObject(typeof metadata === 'string' ? safeParse(metadata) : metadata) ?? {};
    return {
      sessionId,
      key: ownerKey,
      sessionType: String(row.session_type ?? 'session'),
      title: String(row.title ?? ''),
      workstreamId: (row.parent_session_id as string | null) ?? null,
      createdBySessionId: (row.created_by_session_id as string | null) ?? null,
      status: ((row.status as string) || 'idle') as OwnedSessionStatus,
      hasPendingPrompt: md.hasPendingPrompt === true,
      queuedPromptCount: queued.get(sessionId) ?? 0,
      createdAt: toMillis(row.created_at) ?? 0,
      updatedAt: toMillis(row.updated_at) ?? 0,
      ownerMetadata: readOwnerMetadata(md),
    };
  });
}

function readUsage(metadata: unknown): OwnedSessionUsage {
  const md = plainObject(typeof metadata === 'string' ? safeParse(metadata) : metadata);
  const usage = plainObject(md?.tokenUsage) ?? {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  // Cache counters were added after tokenUsage shipped; older rows read as 0.
  const inputTokens = num(usage.inputTokens);
  const outputTokens = num(usage.outputTokens);
  const cacheReadInputTokens = num(usage.cacheReadInputTokens);
  const cacheCreationInputTokens = num(usage.cacheCreationInputTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: num(usage.totalTokens),
    costUSD: num(usage.costUSD),
    cacheReadInputTokens,
    cacheCreationInputTokens,
    allTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens,
  };
}

/**
 * Session-granular usage: the host persists only each session's lifetime
 * counters, so a session counts in full when it was active at or after `since`.
 */
export function summarizeOwnedUsage(
  rows: Array<{ sessionId: string; key: string; lastActivity: number; metadata: unknown }>,
  options: { since: number; key?: string }
): OwnedUsageReport {
  const totals: OwnedSessionUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUSD: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    allTokens: 0,
  };
  const sessions: OwnedUsageReport['sessions'] = [];
  for (const row of rows) {
    if (row.lastActivity < options.since) continue;
    if (options.key && row.key !== options.key) continue;
    const usage = readUsage(row.metadata);
    for (const field of Object.keys(totals) as Array<keyof OwnedSessionUsage>) {
      totals[field] += usage[field];
    }
    sessions.push({ sessionId: row.sessionId, key: row.key, lastActivity: row.lastActivity, ...usage });
  }
  return { since: options.since, totals, sessions };
}

// ---------------------------------------------------------------------------
// Owner metadata and notifications
// ---------------------------------------------------------------------------

const ownerMetadataWrites = new Map<string, Promise<unknown>>();

async function setAutoArchive(scope: ExtensionSessionScope, sessionId: string, minutes: unknown): Promise<void> {
  await requireOwned(scope, sessionId);
  const { autoArchiveAfterMinutes } = sessionPolicyPatch({ autoArchiveAfterMinutes: minutes });
  if (autoArchiveAfterMinutes === undefined) throw new Error('minutes is required');

  // Set the policy and start or reset the timer against the status at write time.
  // A running session receives its timestamp from the normal completion listener.
  await database.query(
    `UPDATE ai_sessions SET metadata = COALESCE(metadata, '{}'::jsonb) ||
      jsonb_build_object(
        'autoArchiveAfterMinutes', $2::integer,
        'autoArchiveCompletedAt', CASE WHEN status = 'idle' AND $2::integer > 0 THEN $3::bigint ELSE NULL END
      )
      WHERE id = $1`,
    [sessionId, autoArchiveAfterMinutes, Date.now()],
  );
}

async function updateOwnerMetadata(scope: ExtensionSessionScope, sessionId: string, patch: unknown) {
  const changes = plainObject(patch);
  if (!changes) throw new Error('patch must be an object');
  // The store merges metadata one level deep, so the bag is read, merged, and
  // written whole. Serialize per session so two patches cannot drop each other.
  const previous = ownerMetadataWrites.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const { session } = await requireOwned(scope, sessionId);
    const bag = { ...readOwnerMetadata(session.metadata) };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete bag[key];
      else bag[key] = value;
    }
    // Not AISessionsRepository.updateMetadata: the store strips owner keys
    // from every ordinary metadata write so nothing else can edit the bag.
    await database.query(OWNER_METADATA_MERGE_SQL, [JSON.stringify({ [OWNER_METADATA_KEY]: bag }), sessionId]);
    return { ownerMetadata: bag };
  });
  ownerMetadataWrites.set(sessionId, next);
  try {
    return await next;
  } finally {
    if (ownerMetadataWrites.get(sessionId) === next) ownerMetadataWrites.delete(sessionId);
  }
}

async function notifyUser(scope: ExtensionSessionScope, options: NotifyUserOptions): Promise<void> {
  const sessionId = requireString(options as unknown as Args, 'sessionId');
  await requireOwned(scope, sessionId);
  // Same delivery as the notify_user tool: OS notification, plus a phone push
  // when urgency is critical.
  await dispatchMetaAgentTool('notify_user', sessionId, scope.workspacePath, {
    sessionId,
    title: options.title,
    body: options.body,
    urgency: options.urgency ?? 'normal',
  });
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Test-only: forget in-memory gates, as a host restart does. */
export function _forgetClaimOnlyGates(): void {
  gates.clear();
  earlySettles.clear();
  gatesRestored = false;
}
