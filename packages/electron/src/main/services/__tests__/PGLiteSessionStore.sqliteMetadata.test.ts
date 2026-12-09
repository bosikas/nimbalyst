// @vitest-environment node
/**
 * updateMetadata's in-SQL merge against a real better-sqlite3 backend, where
 * `metadata || $n` is translated to json_patch. The fake-db tests cannot show
 * that the translated statement actually runs and merges.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PGlite } from '@electric-sql/pglite';

vi.mock('electron', async () => ({
  app: {
    getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
    getName: vi.fn(() => 'test-app'),
    getVersion: vi.fn(() => '1.0.0'),
    on: vi.fn(),
  },
}));

vi.mock('../ai/sessionHostAttribution', () => ({ getLocalHostDeviceId: () => 'desktop' }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { get: vi.fn(), getStore: vi.fn(), updateMetadata: vi.fn() } }));
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { createPGLiteSessionStore } from '../PGLiteSessionStore';
import { createSQLiteStoreAdapter } from '../../database/sqlite/SQLiteStoreAdapter';
import { projectSessionList } from '../../ipc/sessionListProjection';
import { sessionListMetadata } from '../../../renderer/store/atoms/sessionListMetadata';
import { OWNER_METADATA_MERGE_SQL } from '../extensionSessions/sessionOwnership';
import { migrateSessionTrees } from '../sessionTreeMigration';
import { readSessionSubtree, findSessionTreeRoot, onHierarchyMove, MAX_SESSION_DEPTH } from '../sessionHierarchy';
import { applyMobileSessionParent } from '../ai/mobileSessionHierarchy';

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { registerMobileHierarchyAuthority } from '../ai/mobileHierarchySync';
import { registerSessionHierarchyPublication } from '../sync/sessionHierarchyPublication';
import { getLocalHostDeviceId } from '../ai/sessionHostAttribution';
import { readSessionWorkSummary } from '@nimbalyst/runtime/ai/sessionWorkSummary';

let tmpDir: string;
let sqlite: SQLiteDatabase;

it('guards startup profile writes against submitted prompts and existing custom instructions', async () => {
  const store = createPGLiteSessionStore(sqlite);
  const create = (id: string, metadata?: Record<string, unknown>) =>
    store.create({ id, provider: 'openai-codex', workspaceId: '/p', metadata });
  const profile = { path: 'builtin:nimbalyst-development', content: 'Development instructions', sha256: 'fixture' };
  const change = {
    startupInstructionGuard: { provider: 'openai-codex', workspacePath: '/p' },
    metadata: { instructionSnapshot: profile, skipDefaultInstructions: true },
  };
  await create('fresh');
  await store.updateMetadata('fresh', change);
  expect((await store.get('fresh'))?.metadata).toMatchObject(change.metadata);
  await store.updateMetadata('fresh', { ...change, metadata: { instructionSnapshot: null, skipDefaultInstructions: false } });
  expect((await store.get('fresh'))?.metadata?.instructionSnapshot ?? null).toBeNull();

  await create('custom', { instructionSnapshot: { ...profile, path: '/p/custom.md' } });
  await expect(store.updateMetadata('custom', change)).rejects.toThrow();
  await create('submitted', { pendingSubmission: { id: 'pending', prompt: 'Hello', submittedAt: Date.now() } });
  await expect(store.updateMetadata('submitted', change)).rejects.toThrow();
  await create('queued');
  await sqlite.query("INSERT INTO queued_prompts(id,session_id,prompt,status) VALUES ('first-prompt','queued','Hello','pending')");
  await expect(store.updateMetadata('queued', change)).rejects.toThrow();
  await create('started');
  await sqlite.query("INSERT INTO ai_agent_messages(session_id,source,direction,content) VALUES ('started','user','input','Hello')");
  await expect(store.updateMetadata('started', change)).rejects.toThrow();
});

it('guards the same startup profile update on PostgreSQL JSONB', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE TABLE ai_sessions (
        id TEXT PRIMARY KEY, provider TEXT, workspace_id TEXT, status TEXT DEFAULT 'idle',
        is_archived BOOLEAN DEFAULT FALSE, provider_session_id TEXT, branched_from_session_id TEXT,
        session_type TEXT DEFAULT 'session', metadata JSONB
      );
      CREATE TABLE ai_agent_messages (session_id TEXT);
      CREATE TABLE queued_prompts (session_id TEXT, status TEXT);
      INSERT INTO ai_sessions (id, provider, workspace_id, metadata)
      VALUES ('fresh', 'openai-codex', '/p', '{"instructionSnapshot":null,"skipDefaultInstructions":false}');
    `);
    const store = createPGLiteSessionStore(pg);
    const startupInstructionGuard = { provider: 'openai-codex', workspacePath: '/p' };
    const profile = { path: 'builtin:nimbalyst-development', content: 'Development instructions', sha256: 'fixture' };
    const enable = { startupInstructionGuard, metadata: { instructionSnapshot: profile, skipDefaultInstructions: true } };
    await store.updateMetadata('fresh', enable);
    await store.updateMetadata('fresh', { startupInstructionGuard, metadata: { instructionSnapshot: null, skipDefaultInstructions: false } });
    expect((await pg.query("SELECT metadata FROM ai_sessions WHERE id='fresh'")).rows).toEqual([
      { metadata: { instructionSnapshot: null, skipDefaultInstructions: false } },
    ]);
    await pg.exec("INSERT INTO queued_prompts VALUES ('fresh','executing')");
    await expect(store.updateMetadata('fresh', enable)).rejects.toThrow('The session has started');
  } finally {
    await pg.close();
  }
});

it('automatically archives a completed worktree review without archiving its coordinator or deleting its checkout', async () => {
  const store = createPGLiteSessionStore(sqlite);
  const checkout = path.join(tmpDir, 'review-checkout');
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'evidence.txt'), 'Review evidence');
  await sqlite.query("INSERT INTO worktrees(id,workspace_id,name,path,branch) VALUES ('review-tree','/p','Review',$1,'review')", [checkout]);
  await store.create({ id: 'coordinator', provider: 'openai-codex', workspaceId: '/p' });
  const now = Date.now();
  const completedAt = now - 11 * 60_000;
  await store.create({ id: 'worktree-review', provider: 'openai-codex', workspaceId: '/p', parentSessionId: 'coordinator', worktreeId: 'review-tree', metadata: { autoArchiveAfterMinutes: 10, autoArchiveCompletedAt: completedAt } });
  await sqlite.query("UPDATE ai_sessions SET status='idle', last_activity=$1, updated_at=$1, created_at=$1 WHERE id='worktree-review'", [new Date(completedAt).toISOString()]);
  await store.updateMetadata('worktree-review', { isArchived: true, autoArchiveGuard: { minutes: 10, completedAt, cutoff: new Date(now - 10 * 60_000).toISOString() } });
  expect((await store.get('worktree-review'))).toMatchObject({ isArchived: true, worktreeId: 'review-tree', parentSessionId: 'coordinator' });
  expect((await store.get('coordinator'))?.isArchived).toBe(false);
  expect((await sqlite.query("SELECT is_archived FROM worktrees WHERE id='review-tree'")).rows).toEqual([{ is_archived: 0 }]);
  expect(fs.readFileSync(path.join(checkout, 'evidence.txt'), 'utf8')).toBe('Review evidence');
});

it('atomically defers automatic archival for active or pinned descendants and changed policies, then preserves the subtree on archive', async () => {
  const store = createPGLiteSessionStore(sqlite);
  const now = Date.now();
  const completedAt = now - 31 * 60_000;
  const old = new Date(completedAt).toISOString();
  await store.create({ id: 'auto-root', provider: 'openai-codex', workspaceId: '/p', metadata: { autoArchiveAfterMinutes: 30, autoArchiveCompletedAt: completedAt } });
  await store.create({ id: 'auto-child', provider: 'openai-codex', workspaceId: '/p', parentSessionId: 'auto-root' });
  await sqlite.query("UPDATE ai_sessions SET status='idle', last_activity=$1, updated_at=$1, created_at=$1 WHERE id IN ('auto-root','auto-child')", [old]);
  const patch = { isArchived: true, autoArchiveGuard: { minutes: 30, completedAt, cutoff: new Date(now - 30 * 60_000).toISOString() } };
  await sqlite.query("UPDATE ai_sessions SET status='running' WHERE id='auto-child'");
  await expect(store.updateMetadata('auto-root', patch)).rejects.toThrow();
  expect((await store.get('auto-root'))?.isArchived).toBe(false);
  await sqlite.query("UPDATE ai_sessions SET status='idle', is_pinned=TRUE WHERE id='auto-child'");
  await expect(store.updateMetadata('auto-root', patch)).rejects.toThrow();
  await sqlite.query("UPDATE ai_sessions SET is_pinned=FALSE WHERE id='auto-child'");
  await store.updateMetadata('auto-child', { metadata: { hasPendingPrompt: true } });
  await expect(store.updateMetadata('auto-root', patch)).rejects.toThrow();
  await store.updateMetadata('auto-child', { metadata: { hasPendingPrompt: false } });
  await sqlite.query("INSERT INTO queued_prompts(id,session_id,prompt,status) VALUES ('auto-prompt','auto-child','Continue review','pending')");
  await expect(store.updateMetadata('auto-root', patch)).rejects.toThrow();
  await sqlite.query("UPDATE queued_prompts SET status='executing' WHERE id='auto-prompt'");
  await expect(store.updateMetadata('auto-root', patch)).rejects.toThrow();
  await sqlite.query("UPDATE queued_prompts SET status='completed' WHERE id='auto-prompt'");
  await store.updateMetadata('auto-root', { metadata: { autoArchiveAfterMinutes: 0 } });
  await expect(store.updateMetadata('auto-root', patch)).rejects.toThrow();
  await store.updateMetadata('auto-root', { metadata: { autoArchiveAfterMinutes: 30 } });
  await store.updateMetadata('auto-root', patch);
  expect((await store.get('auto-root'))?.isArchived).toBe(true);
  expect((await store.get('auto-child'))?.isArchived).toBe(true);
  expect((await readSessionSubtree(sqlite, 'auto-root', '/p')).map(row => row.id)).toEqual(['auto-root', 'auto-child']);
  await store.updateMetadata('auto-root', { isArchived: false });
  expect((await store.get('auto-root'))?.metadata?.autoArchiveCompletedAt).toBeUndefined();
});

it('persists compact work summaries through SQLite list projection and registry mapping without changing message time', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'summary-session', provider: 'openai-codex', workspaceId: '/p' });
  const before = (await store.get('summary-session'))!.updatedAt;
  const workSummary = { scope: 'Session navigation and context visibility', remaining: 'Review the local build', attention: 'review', areas: ['Navigation'], state: 'ready', coverage: 'complete', updatedAt: 100, throughMessageId: 12 };
  await store.updateMetadata('summary-session', { metadata: { workSummary } });
  const listed = (await store.list('/p')).find(row => row.id === 'summary-session')!;
  expect(listed.workSummary).toEqual(workSummary);
  expect(projectSessionList([listed], new Map())[0].workSummary).toEqual(workSummary);
  expect(sessionListMetadata(listed, '/p').workSummary).toEqual(workSummary);
  expect((await store.get('summary-session'))!.updatedAt).toBe(before);
  expect(readSessionWorkSummary(JSON.stringify(workSummary))).toEqual(workSummary);
});

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-meta-'));
  sqlite = new SQLiteDatabase({
    dbDir: tmpDir,
    schemaDir: path.resolve(__dirname, '..', '..', 'database', 'sqlite', 'schemas'),
    slowQueryThresholdMs: 1000,
    sampleRate: 0,
  });
  await sqlite.initialize();
});

afterEach(async () => {
  await sqlite.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it('merges overlapping metadata updates without losing either key', async () => {
  await sqlite.query(
    `INSERT INTO ai_sessions (id, provider, workspace_id, metadata) VALUES ('s1', 'claude-code', '/p', $1)`,
    [JSON.stringify({ tags: ['ai'] })],
  );
  const store = createPGLiteSessionStore(sqlite);
  await Promise.all([
    store.updateMetadata('s1', { metadata: { hasPendingPrompt: true } }),
    store.updateMetadata('s1', { metadata: { tokenUsage: { totalTokens: 5 } } }),
    store.updateMetadata('s1', { metadata: { phase: 'implementing' } }),
  ]);
  const { rows } = await sqlite.query<{ metadata: string }>(`SELECT metadata FROM ai_sessions WHERE id = 's1'`);
  const metadata = JSON.parse(rows[0].metadata);
  expect(metadata).toMatchObject({ tags: ['ai'], hasPendingPrompt: true, tokenUsage: { totalTokens: 5 }, phase: 'implementing' });
  expect(metadata.activity).toHaveLength(1);
});

it('archives every descendant and lifts children transactionally when deleting an interior session', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'root', provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'child', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'root' });
  await store.create({ id: 'leaf', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'child' });
  await store.updateMetadata('root', { isArchived: true });
  expect((await store.get('leaf'))?.isArchived).toBeTruthy();
  await store.updateMetadata('root', { isArchived: false });
  expect((await store.get('leaf'))?.isArchived).toBeFalsy();
  await store.delete('child');
  expect((await store.get('leaf'))?.parentSessionId).toBe('root');
});

it('rolls back lifted children if deletion fails, and rejects stale undo snapshots', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'root', provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'child', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'root' });
  await store.create({ id: 'leaf', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'child', createdBySessionId: 'child' });
  await sqlite.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON ai_sessions WHEN OLD.id = 'child' BEGIN SELECT RAISE(ABORT, 'blocked delete'); END");
  await expect(store.delete('child')).rejects.toThrow('blocked delete');
  expect((await store.get('leaf'))?.parentSessionId).toBe('child');
  expect((await store.get('leaf'))?.createdBySessionId).toBe('child');
  await store.updateMetadata('leaf', { parentSessionId: 'root' });
  await expect(store.updateMetadata('leaf', { parentSessionId: null, expectedParentSessionId: 'child' })).rejects.toThrow(/parent changed/i);
  expect((await store.get('leaf'))?.parentSessionId).toBe('root');
});

it('rejects cycles and moves whose whole subtree would exceed the depth bound', async () => {
  const store = createPGLiteSessionStore(sqlite);
  for (let i = 0; i <= MAX_SESSION_DEPTH; i++) {
    await store.create({ id: `n${i}`, provider: 'claude-code', workspaceId: '/p', parentSessionId: i ? `n${i - 1}` : null });
  }
  await expect(store.updateMetadata('n0', { parentSessionId: `n${MAX_SESSION_DEPTH}` })).rejects.toThrow(/cycle/i);
  await store.create({ id: 'branch', provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'tip', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'branch' });
  await expect(store.updateMetadata('branch', { parentSessionId: `n${MAX_SESSION_DEPTH - 1}` })).rejects.toThrow(/depth/i);
  expect((await store.get('branch'))?.parentSessionId).toBeNull();
});

it('migrates flat managed siblings ancestors first, keeps reversible metadata, and runs only once', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'wrapper', provider: 'claude-code', workspaceId: '/p', sessionType: 'workstream' });
  await store.create({ id: 'orchestrator', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper' });
  await store.create({ id: 'worker', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'orchestrator' });
  await store.create({ id: 'nested', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'worker' });
  expect((await migrateSessionTrees(sqlite)).moved).toBe(2);
  expect((await store.get('nested'))?.parentSessionId).toBe('worker');
  expect((await store.get('worker'))?.metadata).toMatchObject({ preTreeParentSessionId: 'wrapper' });
  expect((await migrateSessionTrees(sqlite)).moved).toBe(0);
  expect((await store.list('/p')).find(s => s.id === 'wrapper')).toMatchObject({ childCount: 1, descendantCount: 3 });
  expect((await readSessionSubtree(sqlite, 'wrapper', '/p')).map(row => [row.id, Number(row.depth)])).toEqual([
    ['wrapper', 0], ['orchestrator', 1], ['worker', 2], ['nested', 3],
  ]);
  expect(await findSessionTreeRoot(sqlite, 'nested', '/p')).toBe('wrapper');
});

it('applies a phone move through desktop invariants and republishes both accepted and rejected placement with its manager', async () => {
  const store = createPGLiteSessionStore(sqlite);
  for (const id of ['first', 'second']) await store.create({ id, provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'worker', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'first', createdBySessionId: 'first' });
  const publish = vi.fn(async () => {});
  const authority = { get: store.get.bind(store), updateMetadata: store.updateMetadata.bind(store), publish };
  expect(await applyMobileSessionParent(authority, 'worker', 'second')).toEqual({ accepted: true });
  expect(publish).toHaveBeenLastCalledWith('worker', { parentSessionId: 'second', createdBySessionId: null });
  expect(await applyMobileSessionParent(authority, 'second', 'worker')).toMatchObject({ accepted: false });
  expect(publish).toHaveBeenLastCalledWith('second', { parentSessionId: null, createdBySessionId: null });
  expect((await store.get('worker'))?.metadata).toMatchObject({ originalSpawnerSessionId: 'first', managerReassignedByUser: true });
});

// Ownership is assigned by the host at creation and is immutable afterwards;
// only the owning extension (through extensionSessionsService) edits its bag.
it('keeps extension ownership out of reach of ordinary metadata writes and re-creates', async () => {
  const owned = { sessionOwner: { extensionId: 'com.example.owner', key: 'ada' }, ownerMetadata: { chapter: 1 } };
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 's2', provider: 'claude-code', workspaceId: '/p', metadata: owned });

  await store.updateMetadata('s2', {
    metadata: { sessionOwner: { extensionId: 'com.evil', key: 'x' }, ownerMetadata: { chapter: 99 }, phase: 'planning' },
  });
  // A renderer re-issuing sessions:create for an existing id must not wipe the owner.
  await store.create({ id: 's2', provider: 'claude-code', workspaceId: '/p', metadata: { phase: 'implementing' } });

  const { rows } = await sqlite.query<{ metadata: string }>(`SELECT metadata FROM ai_sessions WHERE id = 's2'`);
  expect(JSON.parse(rows[0].metadata)).toMatchObject({ ...owned, phase: 'implementing' });

  // The owner's own bag write (merged in SQL) runs on this backend.
  await sqlite.query(OWNER_METADATA_MERGE_SQL, [JSON.stringify({ ownerMetadata: { chapter: 2 } }), 's2']);
  const after = await sqlite.query<{ metadata: string }>(`SELECT metadata FROM ai_sessions WHERE id = 's2'`);
  expect(JSON.parse(after.rows[0].metadata)).toMatchObject({ sessionOwner: owned.sessionOwner, ownerMetadata: { chapter: 2 } });
});

it('routes phone snapshots through production authority and publishes canonical accepted and rejected rows', async () => {
  const store = createPGLiteSessionStore(sqlite);
  for (const id of ['root', 'other']) await store.create({ id, provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'child', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'root', createdBySessionId: 'root' });
  await sqlite.query("INSERT INTO worktrees (id, workspace_id, name, path, branch) VALUES ('wt', '/p', 'wt', '/p/wt', 'tree-test')");
    await store.create({ id: 'worktree-parent', provider: 'claude-code', workspaceId: '/p', worktreeId: 'wt' });
    await store.create({ id: 'foreign', provider: 'claude-code', workspaceId: '/foreign' });
  for (let depth = 0; depth <= MAX_SESSION_DEPTH; depth++) await store.create({ id: `deep-${depth}`, provider: 'claude-code', workspaceId: '/p', parentSessionId: depth ? `deep-${depth - 1}` : null });
  vi.mocked(AISessionsRepository.getStore).mockReturnValue(store);
  vi.mocked(AISessionsRepository.get).mockImplementation(id => store.get(id));
  vi.mocked(AISessionsRepository.updateMetadata).mockImplementation((id, patch) => store.updateMetadata(id, patch));
  const cache = new Map<string, any>();
  const listeners = new Set<(entries: any[], isCurrent: () => boolean) => void | Promise<void>>();
  const provider = {
    onHierarchySnapshot: (callback: any) => { listeners.add(callback); return () => listeners.delete(callback); },
    getCachedIndexEntry: (id: string) => cache.get(id),
    pushChange: vi.fn(async (id: string, change: any) => { cache.set(id, { ...cache.get(id), ...change.metadata }); return { published: true }; }),
  };
  const publishUnsubscribe = registerSessionHierarchyPublication(provider as any);
  const authorityUnsubscribe = registerMobileHierarchyAuthority(provider as any);
  async function phoneMove(id: string, parentSessionId: string | null) {
    const entry = { sessionId: id, hostDeviceId: getLocalHostDeviceId(), parentSessionId, createdBySessionId: 'stale-phone-manager', updatedAt: Date.now() };
    cache.set(id, entry);
    await Promise.all([...listeners].map(listener => listener([entry], () => true)));
    return provider.pushChange.mock.calls.filter(([sessionId]) => sessionId === id).at(-1)?.[1].metadata;
  }
  try {
    expect(await phoneMove('child', 'root')).toMatchObject({ parentSessionId: 'root', createdBySessionId: 'root' });
    expect(await phoneMove('child', 'other')).toMatchObject({ parentSessionId: 'other', createdBySessionId: null });
    expect((await store.get('child'))?.createdBySessionId).toBeNull();
    expect(await phoneMove('other', 'child')).toMatchObject({ parentSessionId: null, createdBySessionId: null });
    expect((await store.get('other'))?.parentSessionId).toBeNull();
    expect(await phoneMove('child', 'worktree-parent')).toMatchObject({ parentSessionId: 'worktree-parent', createdBySessionId: null });
    expect(await phoneMove('child', 'foreign')).toMatchObject({ parentSessionId: 'worktree-parent', createdBySessionId: null });
    expect(await phoneMove('child', null)).toMatchObject({ parentSessionId: null, createdBySessionId: null });
    expect((await store.get('child'))?.createdBySessionId).toBeNull();
    expect(await phoneMove('child', `deep-${MAX_SESSION_DEPTH}`)).toMatchObject({ parentSessionId: null, createdBySessionId: null });
    expect((await store.get('child'))?.parentSessionId).toBeNull();
  } finally { authorityUnsubscribe(); publishUnsubscribe(); }
});

it('republishes manager removal when deleting the spawner of a separate-container root', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'manager', provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'separate-root', provider: 'claude-code', workspaceId: '/p', createdBySessionId: 'manager' });
  const moves = vi.fn(async () => {});
  const unsubscribe = onHierarchyMove(moves);
  try {
    await store.delete('manager');
    expect((await store.get('separate-root'))?.createdBySessionId).toBeNull();
    expect(moves).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'separate-root', parentId: null, previousManagerId: 'manager', managerId: null }));
  } finally { unsubscribe(); }
});

it('rejects a moved subtree containing a legacy child from another workspace', async () => {
  const store = createPGLiteSessionStore(sqlite);
  for (const id of ['root', 'target']) await store.create({ id, provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'child', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'root' });
  await sqlite.query("INSERT INTO ai_sessions (id, provider, workspace_id, parent_session_id) VALUES ('foreign-descendant', 'claude-code', '/other', 'child')");
  await expect(store.updateMetadata('child', { parentSessionId: 'target' })).rejects.toThrow(/workspace/i);
  expect((await store.get('child'))?.parentSessionId).toBe('root');
});

it('keeps manager ownership and workspace identity in the authoritative workspace', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'manager', provider: 'claude-code', workspaceId: '/other' });
  await expect(store.create({ id: 'bad-manager', provider: 'claude-code', workspaceId: '/p', createdBySessionId: 'manager' })).rejects.toThrow(/manager/i);
  await store.create({ id: 'root', provider: 'claude-code', workspaceId: '/p' });
  await expect(store.updateMetadata('root', { workspaceId: '/other' })).rejects.toThrow(/workspace/i);
});

it('preserves explicit null provenance on migration and repeated user reassignments', async () => {
  const store = createPGLiteSessionStore(sqlite);
  for (const id of ['manager', 'A', 'B', 'unspawned']) await store.create({ id, provider: 'claude-code', workspaceId: '/p' });
  await store.create({ id: 'escaped', provider: 'claude-code', workspaceId: '/p', createdBySessionId: 'manager' });
  await migrateSessionTrees(sqlite);
  expect(Object.prototype.hasOwnProperty.call((await store.get('escaped'))!.metadata!, 'preTreeParentSessionId')).toBe(true);
  expect((await store.get('escaped'))?.metadata?.preTreeParentSessionId).toBeNull();
  for (const parentSessionId of ['A', 'B', 'A']) await store.updateMetadata('unspawned', { parentSessionId });
  expect(Object.prototype.hasOwnProperty.call((await store.get('unspawned'))!.metadata!, 'originalSpawnerSessionId')).toBe(true);
  expect((await store.get('unspawned'))?.metadata?.originalSpawnerSessionId).toBeNull();
});

it('resumes interrupted migration using backed-up original manager containers', async () => {
  const store = createPGLiteSessionStore(sqlite);
  await store.create({ id: 'wrapper', provider: 'claude-code', workspaceId: '/p', sessionType: 'workstream' });
  await store.create({ id: 'root', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper' });
  for (let index = 0; index < 100; index++) await store.create({ id: `m${index}`, provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'root' });
  await store.create({ id: 'leaf', provider: 'claude-code', workspaceId: '/p', parentSessionId: 'wrapper', createdBySessionId: 'm0' });
  let calls = 0;
  const interrupted = { query: sqlite.query.bind(sqlite), runTransaction: async (statements: any[]) => {
    if (++calls === 2) throw new Error('interrupted migration');
    await sqlite.runTransaction(statements);
  } };
  await expect(migrateSessionTrees(interrupted)).rejects.toThrow('interrupted migration');
  expect((await store.get('leaf'))?.parentSessionId).toBe('wrapper');
  expect(await migrateSessionTrees(sqlite)).toEqual({ moved: 1 });
  expect((await store.get('leaf'))?.parentSessionId).toBe('m0');
  expect((await store.get('leaf'))?.metadata?.preTreeParentSessionId).toBe('wrapper');
});

it('carries the persisted context fill from list and search through both list projections', async () => {
  const insert = (id: string, title: string, metadata: object) => sqlite.query(
    `INSERT INTO ai_sessions (id, provider, workspace_id, title, metadata) VALUES ($1, 'claude-code', '/p', $2, $3)`,
    [id, title, JSON.stringify(metadata)],
  );
  await insert('filled', 'Context bar filled', {
    tokenUsage: { totalTokens: 900_000, currentContext: { tokens: 124_000, contextWindow: 200_000, rawResponse: 'x'.repeat(1000) } },
  });
  // Spend without a snapshot (compacted or never reported) is not a fill.
  await insert('spent', 'Context bar spent', { tokenUsage: { totalTokens: 50_000, contextWindow: 200_000 } });
  // The production adapter supplies the FTS5 search helpers the SQLite path needs.
  const store = createPGLiteSessionStore(createSQLiteStoreAdapter(sqlite));
  const toRegistry = (entries: Awaited<ReturnType<typeof store.list>>) =>
    new Map(projectSessionList(entries, new Map()).map(s => [s.id, sessionListMetadata(s, '/p').contextUsage]));

  for (const entries of [await store.list('/p'), await store.search('/p', 'Context bar')]) {
    const registry = toRegistry(entries);
    expect(registry.get('filled')).toEqual({ tokens: 124_000, contextWindow: 200_000 });
    expect(registry.has('spent')).toBe(true);
    expect(registry.get('spent')).toBeUndefined();
  }
});

it('carries the user-created workstream marker from stored metadata to the registry row', async () => {
  const insert = (id: string, sessionType: string, metadata: object) => sqlite.query(
    `INSERT INTO ai_sessions (id, provider, workspace_id, title, session_type, metadata) VALUES ($1, 'claude-code', '/p', $1, $2, $3)`,
    [id, sessionType, JSON.stringify(metadata)],
  );
  await insert('made', 'workstream', { userWorkstream: true, isWorkstreamRoot: true });
  // Pre-October auto wrappers carry no marker and stay mergeable.
  await insert('legacy', 'workstream', { isWorkstreamRoot: true });
  await insert('spoofed', 'workstream', { userWorkstream: 'yes' });
  const store = createPGLiteSessionStore(createSQLiteStoreAdapter(sqlite));
  const registry = new Map(projectSessionList(await store.list('/p'), new Map()).map(s => [s.id, sessionListMetadata(s, '/p')]));
  expect(registry.get('made')?.userWorkstream).toBe(true);
  expect(registry.get('legacy')?.userWorkstream).toBeUndefined();
  expect(registry.get('spoofed')?.userWorkstream).toBeUndefined();
});

it('lists and searches sessions from projected metadata, never the whole blob', async () => {
  await sqlite.query(
    `INSERT INTO ai_sessions (id, provider, workspace_id, title, metadata) VALUES ('s1', 'claude-code', '/p', 'Projection probe', $1)`,
    [JSON.stringify({
      metadata: { hasUnread: true },
      hasPendingPrompt: true,
      externalSource: 'openai-codex',
      externalLastActivityAt: 1792500000000,
      phase: 'validating',
      tags: ['bug-fix', 'electron'],
      linkedTrackerItemIds: ['bug_1'],
      sessionOwner: { extensionId: 'com.marius.awm', key: 'run-869' },
      tokenUsage: { totalTokens: 10, currentContext: { tokens: 5, contextWindow: 100 } },
      currentTasks: Array.from({ length: 50 }, (_, i) => ({ taskId: `t${i}`, summary: 'x'.repeat(1000) })),
    })],
  );
  const adapter = createSQLiteStoreAdapter(sqlite);
  const returnedRows: any[] = [];
  const store = createPGLiteSessionStore({
    ...adapter,
    query: async (sql: string, params?: any[]) => {
      const result = await adapter.query(sql, params);
      returnedRows.push(...result.rows);
      return result;
    },
  } as typeof adapter);

  const [listed] = await store.list('/p');
  expect(listed).toMatchObject({
    hasUnread: true,
    hasPendingInteractivePrompt: true,
    externalSource: 'openai-codex',
    externalLastActivityAt: 1792500000000,
    phase: 'validating',
    tags: ['bug-fix', 'electron'],
    linkedTrackerItemIds: ['bug_1'],
    ownerExtensionId: 'com.marius.awm',
    contextUsage: { tokens: 5, contextWindow: 100 },
  });
  const [projected] = projectSessionList([listed], new Map());
  expect(sessionListMetadata(projected, '/p').ownerExtensionId).toBe('com.marius.awm');
  const [found] = await store.search('/p', 'Projection probe');
  expect(found.contextUsage).toEqual({ tokens: 5, contextWindow: 100 });

  const withMetadata = returnedRows.filter(row => row.metadata != null);
  expect(withMetadata.length).toBeGreaterThan(0);
  expect(withMetadata.some(row => JSON.stringify(row.metadata).includes('currentTasks'))).toBe(false);
});
