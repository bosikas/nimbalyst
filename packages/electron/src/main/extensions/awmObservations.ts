import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { installedBuildKey } from './installedBuildKey';
import { findWorkspaceWindowMatch } from '../window/WindowManager';
import { requestFromRenderer } from '../mcp/rendererRequest';
import { database } from '../database/PGLiteDatabaseWorker';
import { sameWorkspaceIdentity } from '../utils/workspaceIdentity';
import { observeWakeGrants, wakeActivityRevision } from '../services/extensionSessions/sessionWakeGrants';
import type { BackendRuntimeContext } from './extensionBackendRpc';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { readSessionOwner } from '../services/extensionSessions/sessionOwnership';
import { backlogToolsFor, claimReceiptsFor, type ClaimToolReceipt } from './awmClaimReceipts';
import { createWorktreeStore } from '../services/WorktreeStore';
import { getDatabase } from '../database/initialize';

type Request = Record<string, unknown>;
type Inventory = {
  request: Request; complete: boolean; callbacks: string[]; leases: string[]; operations: string[];
  evidence?: { hostEpoch: string; peers: {extensionId: string; epoch: string; revision: number}[] };
};
type PeerProof = Inventory & { epoch: string; revision: number };
export type PeerReader = (extensionId: string, moduleId: string, challenge: Request) => Promise<unknown>;
const authorities = [
  ['com.marius.runtime', 'runtime-leases'],
  ['com.marius.prreview', 'pr-review-runner'],
] as const;
const categories = ['callbacks', 'leases', 'operations'] as const;
const challenges = new Map<string, number>();
const observationEpoch = randomUUID();
let writeRevision = 0;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const protocol = 'com.marius.sessionarchive/tree-hold-v1';
const commonFields = ['nonce', 'workspacePath', 'hostBuild', 'purpose', 'scope'];
const workspaceFields = new Set([...commonFields, 'entryId', 'entryRev', 'approvalHash', 'treeId', 'permitId']);
const runFields = new Set([...commonFields, 'runId', 'runRev', 'ownerKey', 'sessionIds', 'inputHash', 'holdHash']);
const sessionWrites = new Set<{ workspacePath: string }>();
const readOps = new Set(['getStatus', 'getResult', 'listOwned', 'getUsage']);

export async function trackSessionOperation<T>(ctx: BackendRuntimeContext, op: string, perform: () => Promise<T>): Promise<T> {
  if (ctx.extensionId !== 'com.marius.awm' || readOps.has(op)) return perform();
  const active = { workspacePath: ctx.workspacePath };
  sessionWrites.add(active);
  writeRevision++;
  try { return await perform(); }
  finally { sessionWrites.delete(active); writeRevision++; }
}

// One SQL statement gives all durable sources a common snapshot, including
// archived owners and delivered wakes whose target belongs to another extension.
export const resourceSnapshotSql = `
SELECT 'session' AS kind, s.workspace_id, s.id AS session_id, s.id AS id, s.status,
       s.metadata->'sessionOwner'->>'key' AS owner_key, s.metadata->>'hasPendingPrompt' AS prompt
FROM ai_sessions s WHERE s.metadata->'sessionOwner'->>'extensionId' = $1
UNION ALL
SELECT 'queue', s.workspace_id, s.id, q.id, q.status, NULL, NULL
FROM queued_prompts q JOIN ai_sessions s ON s.id = q.session_id WHERE q.status IN ('pending','executing')
UNION ALL
SELECT 'wakeup', w.workspace_id, w.session_id, w.id, w.status, NULL, NULL
FROM ai_session_wakeups w WHERE w.status IN ('pending','waiting_for_workspace','overdue','firing')
ORDER BY kind, id`;

interface Fact { kind: string; workspace_id: string; session_id: string; id: string; status: string; owner_key: string | null; prompt: unknown }
async function snapshot(ctx: BackendRuntimeContext, key?: string) {
  const { rows } = await database.query<Fact>(resourceSnapshotSql, [ctx.extensionId]);
  const workspace = rows.filter(row => sameWorkspaceIdentity(row.workspace_id, ctx.workspacePath));
  const sessions = workspace.filter(row => row.kind === 'session' && (!key || row.owner_key === key));
  const ids = new Set(sessions.map(row => row.session_id));
  const facts = key ? workspace.filter(row => ids.has(row.session_id)) : workspace;
  return { facts, ids: [...ids].sort(), grants: observeWakeGrants(ctx.workspacePath, key ? ids : undefined),
    writers: [...sessionWrites].filter(w => sameWorkspaceIdentity(w.workspacePath, ctx.workspacePath)).length,
    writeRevision, wakeRevision: wakeActivityRevision() };
}

async function peerSnapshot(readPeer: PeerReader, request: Request, observationPass: number) {
  const challenge = { ...request, observationEpoch, observationPass };
  return Promise.all(authorities.map(async ([id, module]) => {
    const reply = await readPeer(id, module, challenge) as Partial<PeerProof> | null;
    if (!reply || !isDeepStrictEqual(reply.request, challenge) || reply.complete !== true ||
        typeof reply.epoch !== 'string' || !reply.epoch || !Number.isSafeInteger(reply.revision) || reply.revision! < 0 ||
        !categories.every(k => Array.isArray(reply[k]) && reply[k]!.every(s => typeof s === 'string' && s.length > 0))) {
      throw new Error('Incomplete peer snapshot');
    }
    return { epoch: reply.epoch, revision: reply.revision!, callbacks: reply.callbacks!, leases: reply.leases!, operations: reply.operations! };
  }));
}

const claimFields = new Set(['nonce', 'workspacePath', 'hostBuild', 'sessionId', 'ownerKey']);
/**
 * T4: the Backlog tools an AWM-owned writer session can call and its
 * conditional claim tool receipts. `complete: false` means unknown, never absent.
 */
async function observeClaimTool(ctx: BackendRuntimeContext, request: Request) {
  const unknown = { request, complete: false, tools: [] as string[], receipts: [] as ClaimToolReceipt[] };
  try {
    const { sessionId, ownerKey, hostBuild } = request;
    if (Object.keys(request).some(field => !claimFields.has(field)) || typeof sessionId !== 'string' || !sessionId ||
        typeof ownerKey !== 'string' || !/^awm-run-[0-9a-z]{8,40}$/.test(ownerKey) ||
        typeof hostBuild !== 'string' || !hostBuild || hostBuild !== await installedBuildKey()) return unknown;
    const session = await AISessionsRepository.get(sessionId);
    const owner = readSessionOwner(session?.metadata);
    if (!session || !sameWorkspaceIdentity(session.workspacePath, ctx.workspacePath!) ||
        owner?.extensionId !== ctx.extensionId || owner.key !== ownerKey) return unknown;
    return { request, complete: true, hostEpoch: observationEpoch, sessionId,
      tools: backlogToolsFor(ctx.workspacePath!, owner.extensionId), receipts: claimReceiptsFor(sessionId, ctx.workspacePath!) };
  } catch {
    return unknown;
  }
}

/**
 * The workspace's worktree rows, as the renderer's `worktree:list` reads them,
 * so a backend can check its worktrees without an open panel. Scope is the
 * runtime's own workspace, never a path from the payload.
 */
export async function listWorkspaceWorktrees(ctx: BackendRuntimeContext) {
  if (!ctx.workspacePath) throw new Error('Worktree list needs a workspace-bound backend');
  const db = getDatabase();
  if (!db) throw new Error('Database not initialized');
  const rows = await createWorktreeStore(db).list(ctx.workspacePath);
  return { workspacePath: ctx.workspacePath, observedAt: new Date().toISOString(),
    worktrees: rows.map(w => ({ id: w.id, path: w.path, branch: w.branch ?? null, isArchived: Boolean(w.isArchived),
      sessionCount: (w as { sessionCount?: number | null }).sessionCount ?? null, projectPath: w.projectPath })) };
}

/**
 * Create a worktree for the calling backend's own workspace, the same way the
 * window's worktree:create does, so a backend can start work without a panel
 * open. Only a plain name is accepted; the base follows the project's setting.
 */
export async function createWorkspaceWorktree(ctx: BackendRuntimeContext, args: unknown) {
  if (!ctx.workspacePath) throw new Error('Worktree creation needs a workspace-bound backend');
  const name = (args as { name?: unknown } | null)?.name;
  if (name !== undefined && (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(name)))
    throw new Error('A worktree name uses letters, digits, dot, dash and underscore');
  const { provisionWorktree } = await import('../services/provisionWorktree');
  return provisionWorktree(ctx.workspacePath, { ...(name && { name }), watchWhenClosed: true });
}

export async function observeAwm(ctx: BackendRuntimeContext, op: string, request: Request, readPeer?: PeerReader) {
  if (ctx.extensionId !== 'com.marius.awm' || ctx.moduleId !== 'awm-runner' || !ctx.workspacePath ||
      request?.workspacePath !== ctx.workspacePath) throw new Error('AWM observation scope denied');
  const { nonce } = request;
  const started = performance.now();
  for (const [used, expiry] of challenges) {
    if (expiry > started) break;
    challenges.delete(used);
  }
  if (typeof nonce !== 'string' || !uuid.test(nonce) || challenges.has(nonce) || challenges.size >= 65536) {
    throw new Error('Invalid or previously used observation challenge');
  }
  challenges.set(nonce, started + 60000);
  if (op === 'probeArchive') {
    if (Object.keys(request).some(field => field !== 'workspacePath' && field !== 'nonce')) return null;
    const match = findWorkspaceWindowMatch(ctx.workspacePath);
    if (!match?.isActive || match.matchedPath !== ctx.workspacePath || !readPeer) return null;
    const secret = randomUUID();
    const backendNonce = randomUUID();
    const backend = await readPeer('com.marius.sessionarchive', 'archive-audit', {action: 'probe', nonce: backendNonce}) as Record<string, unknown> | null;
    if (!backend || backend.workspacePath !== ctx.workspacePath || backend.nonce !== backendNonce ||
        backend.protocol !== protocol || backend.backendVersion !== '0.19.0') return null;
    const result = await requestFromRenderer<Record<string, unknown>>(match.window, 'extension:probe-archive',
      { workspacePath: ctx.workspacePath, nonce: secret }, { authenticateFrame: true, timeoutMs: 5000 });
    const current = findWorkspaceWindowMatch(ctx.workspacePath);
    if (performance.now() - started > 5000 || !current?.isActive || current.window !== match.window ||
        current.matchedPath !== ctx.workspacePath || result.status !== 'responded') return null;
    const proof = result.response;
    if (proof?.nonce !== secret || proof.workspacePath !== ctx.workspacePath || proof.protocol !== protocol ||
        proof.backendVersion !== '0.19.0' || proof.rendererVersion !== proof.backendVersion) return null;
    return { nonce, workspacePath: ctx.workspacePath, protocol, backendVersion: proof.backendVersion, rendererVersion: proof.rendererVersion };
  }
  if (op === 'observeClaimTool') return observeClaimTool(ctx, request);
  if (op !== 'observeResources') throw new Error('Unknown observation method');
  const empty = (): Inventory => ({ request, complete: false, callbacks: [], leases: [], operations: [] });
  const inventory = empty();
  try {
    if (!readPeer || typeof request.hostBuild !== 'string' || !request.hostBuild || request.hostBuild !== await installedBuildKey()) return inventory;
    const run = request.scope === 'run' || (request.scope === undefined && typeof request.runId === 'string');
    if (!run && request.scope !== 'workspace') return inventory;
    if (Object.keys(request).some(field => !(run ? runFields : workspaceFields).has(field))) return inventory;
    const key = run ? request.ownerKey : undefined;
    if (run && (typeof request.runId !== 'string' || !/^run-[0-9a-z]{8,40}$/.test(request.runId) ||
        key !== 'awm-' + request.runId || !Array.isArray(request.sessionIds))) return inventory;
    const owner = typeof key === 'string' ? key : undefined;
    const first = await snapshot(ctx, owner);
    if (run && (!first.ids.length || !isDeepStrictEqual(first.ids, request.sessionIds))) return inventory;
    const peers = await peerSnapshot(readPeer, request, 1);
    const middle = await snapshot(ctx, owner);
    if (!isDeepStrictEqual(first, middle) || !isDeepStrictEqual(peers, await peerSnapshot(readPeer, request, 2)) ||
        !isDeepStrictEqual(first, await snapshot(ctx, owner))) return inventory;
    for (const reply of peers) {
      for (const category of categories) inventory[category].push(...reply[category].map(() => category));
    }
    for (const row of middle.facts) {
      if (row.kind === 'wakeup') inventory.callbacks.push('scheduled-wakeup');
      if (row.kind === 'queue') inventory.operations.push('queued-prompt');
      if (row.kind === 'session' && (!['idle','error','interrupted'].includes(row.status) ||
          (row.prompt != null && !['false','0'].includes(String(row.prompt))))) inventory.operations.push('session');
    }
    inventory.callbacks.push(...middle.grants.map(() => 'session-wake-grant'));
    inventory.operations.push(...Array<string>(middle.writers).fill('session-write'));
    inventory.complete = performance.now() - started <= 10000;
    if (inventory.complete) inventory.evidence = { hostEpoch: observationEpoch, peers: peers.map((peer, i) => ({
      extensionId: authorities[i][0], epoch: peer.epoch, revision: peer.revision
    })) };
    return inventory;
  } catch {
    return empty();
  }
}
