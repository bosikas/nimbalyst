// @vitest-environment node
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const sessions = new Map<string, any>();
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: {
    get: vi.fn(async (id: string) => sessions.get(id) ?? null),
    create: vi.fn(async () => {}),
    updateMetadata: vi.fn(async () => {}),
  },
}));
const dbQuery = vi.fn();
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query: (...a: unknown[]) => dbQuery(...a) } }));
const dispatchMetaAgentTool = vi.fn();
vi.mock('../../../mcp/metaAgentServer', () => ({ dispatchMetaAgentTool: (...a: unknown[]) => dispatchMetaAgentTool(...a) }));
vi.mock('../../session/broadcastSessionCreated', () => ({ broadcastSessionCreated: vi.fn() }));
const CLAIM_ALIAS = 'mcp__nimbalyst-backlog__backlog_claim_if_status';
vi.mock('../../../extensions/awmClaimReceipts', () => ({
  AWM_EXTENSION_ID: 'com.marius.awm',
  claimToolNamesFor: vi.fn(() => [CLAIM_ALIAS]),
}));
let stateListener: ((event: { type: string; sessionId: string }, queuedPromptId?: string) => void) | null = null;
vi.mock('@nimbalyst/runtime/ai/server/SessionStateManager', () => ({
  getSessionStateManager: () => ({
    subscribe: (fn: typeof stateListener) => {
      stateListener = fn;
      return () => {
        stateListener = null;
      };
    },
  }),
}));

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import {
  OWNED_SESSIONS_SQL,
  _forgetClaimOnlyGates,
  dispatchExtensionSessionsOp,
  restoreClaimOnlyGates,
  setOwnedSessionEventSink,
  startExtensionSessionService,
  summarizeOwnedUsage,
} from '../extensionSessionsService';
import { OWNER_METADATA_MERGE_SQL, isParentNotificationSuppressed, stripOwnerControlledMetadata } from '../sessionOwnership';import { translateAndBind } from '../../../database/sqlite/dialectTranslator';
import { issueSessionWakeGrant } from '../sessionWakeGrants';
import { dispatchClaimedQueuedPrompt, SessionProcessingGuard } from '../../ai/queuedPromptDispatcher';
import type { SendMessageHandler } from '../../ai/MessageStreamingHandler';
import { claimOnlyPreToolDecision } from '@nimbalyst/runtime/ai/server/permissions/claimOnlyGate';
import { setStartupPromptPreviewer } from '../../startupPromptPreviewer';

const WS = '/ws/project';
const ME = 'com.example.owner';
const scope = { extensionId: ME, workspacePath: WS };
const owner = (extensionId: string, key = 'ada', extra: Record<string, unknown> = {}) => ({
  sessionOwner: { extensionId, key, ...extra },
});

const queue = {
  interruptCurrentTurn: vi.fn(async (_id: string) => ({ success: true })),
  queuePromptForSession: vi.fn(async () => ({ id: 'q-1', prompt: 'p', createdAt: 1 })),
  triggerQueuedPromptProcessingForSession: vi.fn(async () => true),
};

beforeEach(() => {
  vi.clearAllMocks();
  sessions.clear();
  sessions.set('mine', { id: 'mine', workspacePath: WS, sessionType: 'session', metadata: owner(ME) });
  sessions.set('mine-ws', { id: 'mine-ws', workspacePath: WS, sessionType: 'workstream', metadata: owner(ME) });
  sessions.set('theirs', { id: 'theirs', workspacePath: WS, sessionType: 'session', metadata: owner('com.other') });
  sessions.set('theirs-ws', { id: 'theirs-ws', workspacePath: WS, sessionType: 'workstream', metadata: owner('com.other') });
  sessions.set('plain', { id: 'plain', workspacePath: WS, sessionType: 'session', metadata: {} });
  sessions.set('mine-elsewhere', { id: 'mine-elsewhere', workspacePath: '/ws/other', metadata: owner(ME) });
  dbQuery.mockResolvedValueOnce({ rows: [] });
  startExtensionSessionService(queue);
  // Start restores claim-only gates with one read; the tests below count their own queries.
  dbQuery.mockClear();
});

describe('extension session broker scoping', () => {
  it('wakes only the token target once, preserving ownership and denying reads', async () => {
    const token = issueSessionWakeGrant(scope, 'plain');
    await expect(dispatchExtensionSessionsOp(scope, 'wake', { token, prompt: '  CI failed  ', sessionId: 'theirs' }))
      .resolves.toEqual({ queuedPromptId: 'q-1' });
    expect(queue.queuePromptForSession).toHaveBeenCalledWith('plain', 'CI failed', undefined, {
      promptProvenance: { actor: 'system', origin: 'automation' },
    });
    await expect(dispatchExtensionSessionsOp(scope, 'wake', { token, prompt: 'again' })).rejects.toThrow(/Invalid/);
    await expect(dispatchExtensionSessionsOp(scope, 'getResult', { sessionId: 'plain' })).rejects.toThrow(/not owned/);
    expect(AISessionsRepository.updateMetadata).not.toHaveBeenCalled();
    expect(queue.queuePromptForSession).toHaveBeenCalledTimes(1);
  });

  it('validates prompt before consumption and rejects canceled or unavailable targets', async () => {
    const token = issueSessionWakeGrant(scope, 'plain');
    await expect(dispatchExtensionSessionsOp(scope, 'wake', { token, prompt: ' ' })).rejects.toThrow(/prompt/);
    await dispatchExtensionSessionsOp(scope, 'revokeWake', { token });
    await expect(dispatchExtensionSessionsOp(scope, 'wake', { token, prompt: 'CI done' })).rejects.toThrow(/Invalid/);
    for (const sessionId of ['missing', 'mine-elsewhere', 'mine-ws']) {
      await expect(dispatchExtensionSessionsOp(scope, 'wake', {
        token: issueSessionWakeGrant(scope, sessionId), prompt: 'CI done',
      })).rejects.toThrow(/unavailable/);
    }
    sessions.get('plain').isArchived = true;
    await expect(dispatchExtensionSessionsOp(scope, 'wake', {
      token: issueSessionWakeGrant(scope, 'plain'), prompt: 'CI done',
    })).rejects.toThrow(/unavailable/);
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();
  });
  it('interrupts only an owned provider session and returns the host result', async () => {
    const interrupt = (sessionId: string) => dispatchExtensionSessionsOp(scope, 'interruptCurrentTurn', { sessionId });
    await expect(interrupt('mine-ws')).rejects.toThrow(/workstream/i);
    expect(queue.interruptCurrentTurn).not.toHaveBeenCalled();
    await expect(interrupt('mine')).resolves.toEqual({ success: true });
    expect(queue.interruptCurrentTurn).toHaveBeenCalledWith('mine');
    queue.interruptCurrentTurn.mockResolvedValueOnce({ success: false });
    await expect(interrupt('mine')).resolves.toEqual({ success: false });
  });

  it('refuses every per-session op on sessions this extension does not own in this workspace', async () => {
    for (const sessionId of ['theirs', 'plain', 'mine-elsewhere', 'missing']) {
      for (const [op, args] of [
        ['interruptCurrentTurn', { sessionId }],
        ['sendPrompt', { sessionId, prompt: 'go' }],
        ['getStatus', { sessionId }],
        ['setAutoArchive', { sessionId, minutes: 30 }],
        ['getResult', { sessionId }],
        ['updateOwnerMetadata', { sessionId, patch: { chapter: 2 } }],
        ['notifyUser', { sessionId, title: 't', body: 'b' }],
      ] as const) {
        await expect(dispatchExtensionSessionsOp(scope, op, args), `${op} on ${sessionId}`).rejects.toThrow(
          /not owned by this extension/
        );
      }
    }
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();
    expect(AISessionsRepository.updateMetadata).not.toHaveBeenCalled();
    expect(dispatchMetaAgentTool).not.toHaveBeenCalled();
    expect(dbQuery).not.toHaveBeenCalled();

    const sent = await dispatchExtensionSessionsOp(scope, 'sendPrompt', { sessionId: 'mine', prompt: 'go' });
    expect(sent).toEqual({ queuedPromptId: 'q-1' });
    expect(queue.triggerQueuedPromptProcessingForSession).toHaveBeenCalledWith('mine', WS, 'meta-agent');
  });

  it('creates an owned session in one write, stamping the extension id from the host scope', async () => {
    const result = (await dispatchExtensionSessionsOp(scope, 'create', {
      ownerKey: 'ada',
      name: 'Ada, Monday shift',
      provider: 'claude-code',
      model: 'opus',
      directive: 'You are Ada.',
      effortLevel: 'high',
      autoArchiveAfterMinutes: 30,
      workstreamId: 'mine-ws',
      ownerMetadata: { chapter: 1 },
      routeChildUpdatesToOwner: true,
      prompt: 'Start the shift',
      // Forged fields a module might try to smuggle in; the host ignores them.
      extensionId: 'com.other',
      sessionOwner: { extensionId: 'com.other', key: 'x' },
    })) as { sessionId: string; queuedPromptId: string | null };

    expect(AISessionsRepository.create).toHaveBeenCalledTimes(1);
    const row = vi.mocked(AISessionsRepository.create).mock.calls[0][0] as any;
    expect(row).toMatchObject({
      id: result.sessionId,
      provider: 'claude-code',
      model: 'claude-code:opus',
      title: 'Ada, Monday shift',
      workspaceId: WS,
      parentSessionId: 'mine-ws',
      hasBeenNamed: true,
    });
    expect(row.metadata).toEqual({
      sessionOwner: { extensionId: ME, key: 'ada', routeChildUpdatesToOwner: true },
      ownerMetadata: { chapter: 1 },
      sessionDirective: 'You are Ada.',
      effortLevel: 'high',
      autoArchiveAfterMinutes: 30,
      instructionSnapshot: null,
      skipDefaultInstructions: false,
    });
    expect(AISessionsRepository.updateMetadata).not.toHaveBeenCalled();
    // The prompt is queued only after the row (and its owner) exists.
    expect(vi.mocked(AISessionsRepository.create).mock.invocationCallOrder[0]).toBeLessThan(
      queue.queuePromptForSession.mock.invocationCallOrder[0]
    );
    expect(result.queuedPromptId).toBe('q-1');

    // A container or spawner owned by another extension cannot be borrowed.
    for (const args of [{ workstreamId: 'theirs-ws' }, { createdBySessionId: 'theirs' }]) {
      await expect(
        dispatchExtensionSessionsOp(scope, 'create', { ownerKey: 'ada', name: 'n', provider: 'claude-code', model: 'opus', ...args })
      ).rejects.toThrow(/not owned by this extension/);
    }
  });

  describe('owned session instructions and worktrees', () => {
    const createArgs = { ownerKey: 'ada', name: 'Fix PR', provider: 'openai-codex', model: 'gpt-5.5' };
    let workspacePath: string;

    beforeEach(() => {
      workspacePath = mkdtempSync(join(tmpdir(), 'nim-owned-instructions-'));
    });
    afterEach(() => {
      dbQuery.mockReset();
      rmSync(workspacePath, { recursive: true, force: true });
    });

    it.each(['relative', 'absolute'])('snapshots a %s profile with owner metadata before dispatch', async (kind) => {
      const profile = '.claude/agents/pr-fixer.md';
      const contents = '# Fix the pull request\n';
      mkdirSync(join(workspacePath, '.claude', 'agents'), { recursive: true });
      writeFileSync(join(workspacePath, profile), contents);
      const { sessionId } = await dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
        ...createArgs, instructionFile: kind === 'relative' ? profile : join(workspacePath, profile),
        skipDefaultInstructions: true, directive: 'Review the patch.', prompt: 'Start',
      }) as { sessionId: string };
      writeFileSync(join(workspacePath, profile), 'replaced');

      expect(AISessionsRepository.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        id: sessionId,
        metadata: expect.objectContaining({
          sessionOwner: { extensionId: ME, key: 'ada' },
          sessionDirective: 'Review the patch.',
          skipDefaultInstructions: true,
          instructionSnapshot: expect.objectContaining({ content: contents }),
        }),
      }));
      expect(AISessionsRepository.updateMetadata).not.toHaveBeenCalled();
      expect(vi.mocked(AISessionsRepository.create).mock.invocationCallOrder[0])
        .toBeLessThan(queue.queuePromptForSession.mock.invocationCallOrder[0]);
    });

    it('accepts skipping default instructions without an instruction file', async () => {
      await dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
        ...createArgs, skipDefaultInstructions: true,
      });
      expect(AISessionsRepository.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        metadata: expect.objectContaining({ skipDefaultInstructions: true, instructionSnapshot: null }),
      }));
    });

    it('rejects missing or oversized profiles before creating or queueing a session', async () => {
      writeFileSync(join(workspacePath, 'large.md'), 'é'.repeat(12_001));
      await expect(dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
        ...createArgs, instructionFile: 'missing.md', prompt: 'Start',
      })).rejects.toThrow(/missing\.md/);
      await expect(dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
        ...createArgs, instructionFile: 'large.md', prompt: 'Start',
      })).rejects.toThrow(/24,000 UTF-8 bytes/);
      expect(AISessionsRepository.create).not.toHaveBeenCalled();
      expect(queue.queuePromptForSession).not.toHaveBeenCalled();
    });

    it.each([{ instructionFile: 'profile.md' }, { skipDefaultInstructions: true }])(
      'rejects unsupported providers with %j',
      async options => {
        await expect(dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
          ...createArgs, provider: 'claude-code-cli', model: 'opus', ...options,
        })).rejects.toThrow(/Custom session instructions are supported by/);
        expect(AISessionsRepository.create).not.toHaveBeenCalled();
      },
    );

    it('inserts the worktree and dispatches the first prompt there', async () => {
      const worktreePath = join(workspacePath, 'fixer-worktree');
      mkdirSync(worktreePath);
      writeFileSync(join(workspacePath, 'fixer.md'), '# Workspace profile');
      dbQuery.mockResolvedValueOnce({ rows: [{ id: 'fixer-tree', workspace_id: workspacePath, path: worktreePath }] });

      const { sessionId } = await dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
        ...createArgs, cwd: 'fixer-worktree', instructionFile: 'fixer.md', prompt: 'Start',
      }) as { sessionId: string };
      expect(AISessionsRepository.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        id: sessionId, workspaceId: workspacePath, worktreeId: 'fixer-tree',
        metadata: expect.objectContaining({
          instructionSnapshot: expect.objectContaining({ content: '# Workspace profile' }),
        }),
      }));
      expect(queue.triggerQueuedPromptProcessingForSession).toHaveBeenCalledWith(sessionId, worktreePath, 'meta-agent');
    });

    it('rejects worktrees outside the owning workspace', async () => {
      const worktreePath = join(workspacePath, 'foreign-tree');
      mkdirSync(worktreePath);
      dbQuery.mockResolvedValueOnce({ rows: [{ id: 'foreign', workspace_id: '/other', path: worktreePath }] });

      await expect(dispatchExtensionSessionsOp({ ...scope, workspacePath }, 'create', {
        ...createArgs, cwd: worktreePath,
      })).rejects.toThrow(/worktree.*workspace/i);
      expect(AISessionsRepository.create).not.toHaveBeenCalled();
    });
  });

  it.each([-1, 1.5, '30', 525_601])('rejects an invalid auto-archive interval (%j)', async minutes => {
    await expect(dispatchExtensionSessionsOp(scope, 'create', {
      ownerKey: 'ada', name: 'Fix PR', provider: 'openai-codex', model: 'gpt-5.5',
      autoArchiveAfterMinutes: minutes,
    })).rejects.toThrow(/autoArchiveAfterMinutes/);
    await expect(dispatchExtensionSessionsOp(scope, 'setAutoArchive', { sessionId: 'mine', minutes }))
      .rejects.toThrow(/autoArchiveAfterMinutes/);
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
    expect(dbQuery).not.toHaveBeenCalled();
  });

  it('rejects a directive on providers that never read it, and leaves directive-less creates alone', async () => {
    const base = { ownerKey: 'ada', name: 'n', prompt: 'hi' };
    for (const [provider, model] of [['claude', 'claude-sonnet-4-5'], ['openai', 'gpt-5'], ['claude-code-cli', 'opus']]) {
      await expect(
        dispatchExtensionSessionsOp(scope, 'create', { ...base, provider, model, directive: 'You are Ada.' }),
        provider
      ).rejects.toThrow(/does not apply session directives/);
    }
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();

    await dispatchExtensionSessionsOp(scope, 'create', { ...base, provider: 'openai-codex', model: 'gpt-5.5', directive: 'You are Ada.' });
    await dispatchExtensionSessionsOp(scope, 'create', { ...base, provider: 'claude', model: 'claude-sonnet-4-5' });
    const rows = vi.mocked(AISessionsRepository.create).mock.calls.map((c) => c[0] as any);
    expect(rows.map((r) => [r.provider, r.metadata.sessionDirective])).toEqual([
      ['openai-codex', 'You are Ada.'],
      ['claude', undefined],
    ]);
  });

  it('records lean startup limits under the keys spawn_session uses', async () => {
    const base = { ownerKey: 'ada', name: 'n' };
    await dispatchExtensionSessionsOp(scope, 'create', {
      ...base, provider: 'openai-codex', model: 'gpt-5.5', guidance: 'worker',
      mcpServers: ['nimbalyst-awm', 'context-mode', 'nimbalyst-awm'], startupSkills: ['pr-review'], skills: ['deliver', 'pr-review'],
      permissions: 'read-only', generateSummary: false,
    });
    await dispatchExtensionSessionsOp(scope, 'create', { ...base, provider: 'claude-code', model: 'opus', skills: [] });
    await dispatchExtensionSessionsOp(scope, 'create', { ...base, provider: 'claude-code', model: 'opus' });
    const [lean, noSkills, plain] = vi.mocked(AISessionsRepository.create).mock.calls.map((c) => (c[0] as any).metadata);
    expect(lean).toMatchObject({
      guidanceProfile: 'worker',
      mcpServerAllowlist: ['nimbalyst-awm', 'context-mode'],
      startupSkills: ['pr-review'],
      skillAllowlist: ['pr-review', 'deliver'],
      codexPermissions: 'read-only',
      generateSummary: false,
    });
    expect(noSkills.skillAllowlist).toEqual([]);
    for (const key of ['guidanceProfile', 'mcpServerAllowlist', 'startupSkills', 'skillAllowlist', 'codexPermissions', 'generateSummary']) {
      expect(plain).not.toHaveProperty(key);
    }
  });

  it.each([
    ['openai-codex-acp', 'gpt-5.5', undefined],
    ['opencode', 'anthropic/claude-sonnet-4-6', undefined],
  ])('accepts read-only on %s, which enforces it', async (provider, model, toolScope) => {
    await dispatchExtensionSessionsOp(scope, 'create', { ownerKey: 'ada', name: 'n', provider, model, permissions: 'read-only' });
    const [metadata] = vi.mocked(AISessionsRepository.create).mock.calls.map((c) => (c[0] as any).metadata);
    expect(metadata.codexPermissions).toBe('read-only');
    expect(metadata.toolScope).toBe(toolScope);
  });

  it('blocks a workflow pinned to legacy Gemini before creating or queuing a session', async () => {
    await expect(dispatchExtensionSessionsOp(scope, 'create', {
      ownerKey: 'ada', name: 'n', provider: 'antigravity-gemini-agent',
      model: 'gemini-4-hydrogen-medium', permissions: 'read-only', prompt: 'Review the patch.',
    })).rejects.toThrow('Legacy Gemini was retired');
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();
  });

  it('blocks resubmission to an existing legacy Gemini workflow session', async () => {
    sessions.set('mine', {
      ...sessions.get('mine'),
      provider: 'antigravity-gemini-agent',
      model: 'antigravity-gemini-agent:gemini-4-hydrogen-medium',
    });
    await expect(dispatchExtensionSessionsOp(scope, 'sendPrompt', { sessionId: 'mine', prompt: 'Continue.' }))
      .rejects.toThrow('Legacy Gemini was retired');
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();
  });

  it.each([
    [{ guidance: 'owner' }, /guidance must be one of: worker/],
    [{ mcpServers: 'nimbalyst-awm' }, /mcpServers must be an array/],
    [{ mcpServers: [''] }, /mcpServers must be an array/],
    [{ startupSkills: [3] }, /startupSkills must be an array/],
    [{ skills: {} }, /skills must be an array/],
    [{ permissions: 'admin' }, /permissions must be/],
    [{ permissions: 'read-only' }, /cannot enforce read-only/],
    [{ generateSummary: 'no' }, /generateSummary must be a boolean/],
  ])('rejects invalid startup limits %o before creating a session', async (args, error) => {
    await expect(dispatchExtensionSessionsOp(scope, 'create', {
      ownerKey: 'ada', name: 'n', provider: 'claude-code', model: 'opus', prompt: 'hi', ...args,
    })).rejects.toThrow(error);
    expect(AISessionsRepository.create).not.toHaveBeenCalled();
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();
  });

  it('merges owner metadata into the bag without touching the rest of the row metadata', async () => {
    sessions.set('mine', { ...sessions.get('mine'), metadata: { ...owner(ME), ownerMetadata: { chapter: 1, stale: true }, phase: 'x' } });
    const res = await dispatchExtensionSessionsOp(scope, 'updateOwnerMetadata', {
      sessionId: 'mine',
      patch: { chapter: 2, stale: null },
    });
    expect(res).toEqual({ ownerMetadata: { chapter: 2 } });
    // Ordinary updateMetadata strips the bag, so the owner writes it with its own merge.
    expect(dbQuery).toHaveBeenCalledWith(OWNER_METADATA_MERGE_SQL, [JSON.stringify({ ownerMetadata: { chapter: 2 } }), 'mine']);
    expect(AISessionsRepository.updateMetadata).not.toHaveBeenCalled();
  });

  it('lists owned sessions across workspace spellings, drops archived from the roster, keeps them in usage', async () => {
    const usage = (n: number) => ({ tokenUsage: { inputTokens: n, outputTokens: 0, totalTokens: n } });
    const now = new Date().toISOString();
    const row = (id: string, workspace_id: string, is_archived: number | boolean, md: object) => ({
      id, workspace_id, is_archived, title: id, session_type: 'session', status: 'idle',
      created_at: now, updated_at: now, last_activity: now, metadata: JSON.stringify({ ...owner(ME), ...md }),
    });
    const ownedRows = [
      row('alt-spelling', `${WS}/`, 0, usage(1)),
      row('archived', WS, 1, usage(10)),
      row('other-project', '/ws/other', false, usage(100)),
    ];
    dbQuery.mockImplementation(async (sql: string) =>
      sql === OWNED_SESSIONS_SQL ? { rows: ownedRows } : { rows: [{ session_id: 'alt-spelling', count: '2' }] }
    );

    const roster = (await dispatchExtensionSessionsOp(scope, 'listOwned', {})) as Array<{ sessionId: string; queuedPromptCount: number }>;
    expect(roster.map((r) => [r.sessionId, r.queuedPromptCount])).toEqual([['alt-spelling', 2]]);

    const report = (await dispatchExtensionSessionsOp(scope, 'getUsage', { since: 0 })) as { totals: { totalTokens: number } };
    expect(report.totals.totalTokens).toBe(11);
    dbQuery.mockReset();
  });
});

describe('startup prompt preview', () => {
  afterEach(() => setStartupPromptPreviewer(null));

  it('resolves create-equivalent startup inputs in the caller scope without creating anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'preview-profile-'));
    const file = join(dir, 'ROLE.md');
    writeFileSync(file, 'Review only.');
    const result = { provider: 'openai-codex', sections: [], totalChars: 0, notes: [] };
    const previewer = vi.fn(async () => result);
    setStartupPromptPreviewer(previewer);
    try {
      await expect(dispatchExtensionSessionsOp(scope, 'previewStartupPrompt', {
        provider: 'openai-codex', model: 'gpt-5.5', guidance: 'worker', directive: 'Report back.',
        instructionFile: file, skipDefaultInstructions: true, permissions: 'read-only', workspacePath: '/elsewhere',
      })).resolves.toBe(result);
      expect(previewer).toHaveBeenCalledWith({
        provider: 'openai-codex', workspacePath: WS, hasOutOfBandNaming: true, guidanceProfile: 'worker',
        directive: 'Report back.', instructionSnapshot: expect.objectContaining({ content: 'Review only.' }),
        skipDefaultInstructions: true, readOnly: true,
      });
      expect(AISessionsRepository.create).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects what create rejects before building a preview', async () => {
    const previewer = vi.fn();
    setStartupPromptPreviewer(previewer);
    await expect(dispatchExtensionSessionsOp(scope, 'previewStartupPrompt', { provider: 'claude' })).rejects.toThrow(/supports/);
    await expect(dispatchExtensionSessionsOp(scope, 'previewStartupPrompt', { provider: 'claude-code', guidance: 'lean' })).rejects.toThrow(/guidance/);
    await expect(dispatchExtensionSessionsOp(scope, 'previewStartupPrompt', { provider: 'claude-code', permissions: 'read-only' })).rejects.toThrow(/read-only/);
    await expect(dispatchExtensionSessionsOp(scope, 'previewStartupPrompt', { provider: 'claude-code-cli', directive: 'x' })).rejects.toThrow(/directive/);
    await expect(dispatchExtensionSessionsOp(scope, 'previewStartupPrompt', { provider: 'claude-code', model: 'openai-codex:gpt-5.5' })).rejects.toThrow(/does not belong/);
    expect(previewer).not.toHaveBeenCalled();
  });
});

describe('owned session settle delivery', () => {
  it('attributes only confirmed execution during out-of-order settlement and session reuse', async () => {
    const { SessionStateManager } = await vi.importActual<
      typeof import('@nimbalyst/runtime/ai/server/SessionStateManager')
    >('@nimbalyst/runtime/ai/server/SessionStateManager');
    const stateManager = new SessionStateManager();
    const unsubscribe = stateManager.subscribe(stateListener!, { includeCompletionReceipt: true });
    const legacyListener = vi.fn();
    const unsubscribeLegacy = stateManager.subscribe(legacyListener);
    const sessionId = 'reused';
    sessions.set(sessionId, { ...sessions.get('mine'), id: sessionId });
    const emit = vi.fn();
    const processingSet = new SessionProcessingGuard();
    const queueStore = {
      listPending: vi.fn(async () => []),
      claim: vi.fn(async () => null),
      complete: vi.fn(async () => {}),
      fail: vi.fn(async () => {}),
    };
    let resumeOldDrain!: () => void;
    const oldDrain = new Promise<void>((resolve) => { resumeOldDrain = resolve; });
    const onChainSettled = vi.fn(async (settle: { sessionId: string; queuedPromptId?: string }) => {
      await stateManager.endSession(settle.sessionId, settle.queuedPromptId);
    });
    const sendMessageHandler: SendMessageHandler = async (_event, message, context, _id, _path, confirm) => {
      if (message !== 'skipped' && context && 'queuedPromptId' in context && typeof context.queuedPromptId === 'string') {
        confirm?.(context.queuedPromptId);
      }
      return { content: '' };
    };
    const dispatch = (id: string) => dispatchClaimedQueuedPrompt({
      claimed: { id, prompt: id },
      continueQueuedPromptChain: async (_id, _path, _window, source) => {
        if (source === 'old finally') await oldDrain;
      },
      logError: vi.fn(),
      onChainSettled,
      onPromptClaimed: () => {},
      processingSet,
      queueStore,
      sendMessageHandler,
      sessionId,
      source: id,
      startSession: (options) => stateManager.startSession(options),
      targetWindow: { webContents: { mainFrame: {} } } as Electron.BrowserWindow,
      workspacePath: WS,
    });

    vi.useFakeTimers();
    dbQuery.mockReset().mockResolvedValue({ rows: [{ count: '0' }] });
    setOwnedSessionEventSink({ hasListeners: () => true, emit });
    try {
      await dispatch('old');
      await vi.runAllTimersAsync();
      expect(emit).not.toHaveBeenCalled();

      await dispatch('new');
      await vi.runAllTimersAsync();
      expect(emit).toHaveBeenCalledExactlyOnceWith(ME, WS, expect.objectContaining({
        sessionId, outcome: 'completed', queuedPromptId: 'new',
      }));
      expect(legacyListener).toHaveBeenLastCalledWith({
        type: 'session:completed', sessionId, timestamp: expect.any(Date), workspacePath: WS,
      });

      resumeOldDrain();
      await vi.runAllTimersAsync();
      expect(onChainSettled.mock.calls[1][0]).toMatchObject({ source: 'old' });
      expect(onChainSettled.mock.calls[1][0]).not.toHaveProperty('queuedPromptId');
      expect(emit).toHaveBeenCalledTimes(1);

      await dispatch('skipped');
      await vi.runAllTimersAsync();
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit.mock.calls[1][2]).toMatchObject({ sessionId, outcome: 'completed' });
      expect(emit.mock.calls[1][2]).not.toHaveProperty('queuedPromptId');
    } finally {
      unsubscribe();
      unsubscribeLegacy();
      setOwnedSessionEventSink(null);
      dbQuery.mockReset();
      vi.useRealTimers();
    }
  });

  it('exposes the coordinator in owned session status', async () => {
    sessions.set('mine', { ...sessions.get('mine'), coordinatorSessionId: 'coordinator' });
    dbQuery.mockResolvedValueOnce({ rows: [{ status: 'idle', queued: '0' }] });
    await expect(dispatchExtensionSessionsOp(scope, 'getStatus', { sessionId: 'mine' }))
      .resolves.toMatchObject({ coordinatorSessionId: 'coordinator' });
  });

  it('delivers settles to the owning extension only, and completed only once the queue is empty', async () => {
    const emit = vi.fn();
    setOwnedSessionEventSink({ hasListeners: () => true, emit });
    sessions.set('mine', {
      ...sessions.get('mine'),
      createdBySessionId: 'mine-parent',
      coordinatorSessionId: 'coordinator',
      parentSessionId: 'mine-ws',
      metadata: {
        ...owner(ME),
        tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUSD: 0.01, cacheReadInputTokens: 200, cacheCreationInputTokens: 30 },
      },
    });
    const settle = async (type: string, sessionId: string, pending = '0') => {
      dbQuery.mockResolvedValueOnce({ rows: [{ count: pending }] });
      stateListener!({ type, sessionId });
      await new Promise((r) => setTimeout(r, 0));
    };

    await settle('session:completed', 'mine', '2');
    await settle('session:completed', 'plain');
    await settle('session:streaming', 'mine');
    expect(emit).not.toHaveBeenCalled();

    await settle('session:completed', 'mine');
    await settle('session:waiting', 'mine');
    // A failed queued turn emits error, then the chain cleanup's endSession
    // emits completed. The owner hears only the error until the session runs again.
    await settle('session:error', 'mine');
    await settle('session:completed', 'mine');
    await settle('session:started', 'mine');
    await settle('session:completed', 'mine');
    expect(emit.mock.calls.map((c) => [c[0], c[1], c[2].outcome])).toEqual([
      [ME, WS, 'completed'],
      [ME, WS, 'waiting'],
      [ME, WS, 'error'],
      [ME, WS, 'completed'],
    ]);
    expect(emit.mock.calls[0][2]).toMatchObject({
      sessionId: 'mine',
      ownerKey: 'ada',
      createdBySessionId: 'mine-parent',
      coordinatorSessionId: 'coordinator',
      workstreamId: 'mine-ws',
      tokenUsage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costUSD: 0.01,
        cacheReadInputTokens: 200,
        cacheCreationInputTokens: 30,
        allTokens: 245,
      },
    });
    setOwnedSessionEventSink(null);
  });
});

describe('AWM claim-only turns', () => {
  const AWM = { extensionId: 'com.marius.awm', workspacePath: WS };
  const args = { key: 'AIF-9', status: 'in_progress', owner: 'me', ifStatus: ['next'] };
  const request = (sessionId: string) => ({ sessionId, tool: CLAIM_ALIAS, args, prompt: 'Claim AIF-9.' });
  const send = (body: Record<string, unknown>, at = AWM) => dispatchExtensionSessionsOp(at, 'sendClaimOnlyPrompt', body);
  const denied = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } };
  const writers = { writer: 'claude-code', 'writer-busy': 'claude-code', 'writer-lost': 'claude-code', 'writer-noid': 'claude-code',
    'writer-early': 'claude-code', ordinary: 'claude-code', 'codex-writer': 'openai-codex' };
  type Query = (sql: string, binds?: unknown[]) => Promise<{ rows: any[] }>;

  async function exerciseClaimOnly(query: Query) {
    for (const [id, provider] of Object.entries(writers)) {
      const metadata = owner(AWM.extensionId, 'awm-run-abcdef12');
      sessions.set(id, { id, workspacePath: WS, sessionType: 'session', provider, metadata });
      await query(`INSERT INTO ai_sessions (id, status, metadata) VALUES ($1, 'idle', $2::jsonb)`, [id, JSON.stringify(metadata)]);
    }
    await query("INSERT INTO queued_prompts (id, session_id, status) VALUES ('p0', 'writer-busy', 'pending')");
    dbQuery.mockReset().mockImplementation(query);
    const stored = async (id: string) => {
      const { rows } = await query('SELECT metadata FROM ai_sessions WHERE id = $1', [id]);
      const value = rows[0].metadata;
      return (typeof value === 'string' ? JSON.parse(value) : value).awmClaimOnly;
    };
    const reads = () => dbQuery.mock.calls.length + vi.mocked(AISessionsRepository.get).mock.calls.length;
    _forgetClaimOnlyGates();
    await restoreClaimOnlyGates();

    // Refusals leave no gate and queue nothing.
    await expect(send({ ...request('writer') }, scope)).rejects.toThrow(/limited to AWM/);
    await expect(send(request('codex-writer'))).rejects.toThrow(/openai-codex cannot enforce/);
    await expect(send({ ...request('writer'), tool: 'mcp__nimbalyst-backlog__backlog_set_status' })).rejects.toThrow(/not a conditional claim tool/);
    await expect(send({ ...request('writer'), args: [args] })).rejects.toThrow(/plain object/);
    await expect(send(request('writer-busy'))).rejects.toThrow(/not idle/);
    expect(queue.queuePromptForSession).not.toHaveBeenCalled();
    for (const id of ['writer', 'writer-busy', 'codex-writer']) expect(await stored(id)).toBeUndefined();

    // Concurrent starts: one request acquires the gate and queues; the other is refused.
    const raced = await Promise.allSettled([send(request('writer')), send({ ...request('writer'), prompt: 'Claim again.' })]);
    expect(raced.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((raced.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/already in a claim-only/);
    expect(queue.queuePromptForSession).toHaveBeenCalledTimes(1);
    expect(await stored('writer')).toEqual({ tool: CLAIM_ALIAS, argsJson: JSON.stringify({
      ifStatus: ['next'], key: 'AIF-9', owner: 'me', status: 'in_progress' }), requestId: expect.any(String), queuedPromptId: 'q-1' });

    // A failed or id-less enqueue is ambiguous: the gate stays.
    queue.queuePromptForSession.mockRejectedValueOnce(new Error('ipc lost'));
    await expect(send(request('writer-lost'))).rejects.toThrow(/gate stays/);
    queue.queuePromptForSession.mockResolvedValueOnce({ id: '' } as any);
    await expect(send(request('writer-noid'))).rejects.toThrow(/gate stays/);
    for (const id of ['writer-lost', 'writer-noid']) expect(await stored(id)).toMatchObject({ tool: CLAIM_ALIAS });
    // A claim turn that settles before its id is recorded is still lifted by that exact settle.
    queue.queuePromptForSession.mockImplementationOnce(async () => {
      stateListener!({ type: 'session:started', sessionId: 'writer-early' });
      stateListener!({ type: 'session:completed', sessionId: 'writer-early' }, 'q-early');
      await new Promise((r) => setTimeout(r, 0));
      return { id: 'q-early', prompt: 'p', createdAt: 1 };
    });
    await expect(send(request('writer-early'))).resolves.toEqual({ queuedPromptId: 'q-early' });
    expect(await stored('writer-early')).toBeUndefined();

    // A host restart restores the active gates; then the per-tool check reads no DB row.
    _forgetClaimOnlyGates();
    await restoreClaimOnlyGates();
    const before = reads();
    const reordered = { ifStatus: ['next'], owner: 'me', status: 'in_progress', key: 'AIF-9' };
    await expect(claimOnlyPreToolDecision('writer', CLAIM_ALIAS, reordered)).resolves.toBeNull();
    await expect(claimOnlyPreToolDecision('ordinary', 'Edit', {})).resolves.toBeNull();
    for (const [tool, input] of [
      ['Edit', { file_path: '/ws/project/a.ts', old_string: 'a', new_string: 'b' }],
      ['Write', { file_path: '/ws/project/a.ts', content: 'x' }],
      ['Bash', { command: 'git commit -am x' }],
      ['Task', { prompt: 'edit a.ts' }],
      ['mcp__nimbalyst-backlog__backlog_set_status', args],
      [CLAIM_ALIAS, { ...args, ifStatus: ['next', 'todo'] }],
      [CLAIM_ALIAS, { ...args, extra: true }],
    ] as const) {
      await expect(claimOnlyPreToolDecision('writer', tool, input), tool).resolves.toMatchObject(denied);
    }
    await expect(claimOnlyPreToolDecision('writer-lost', 'Edit', {})).resolves.toMatchObject(denied);
    expect(reads()).toBe(before);
    // An ordinary prompt cannot slip into the claim turn; the gate is not renderer-writable.
    await expect(dispatchExtensionSessionsOp(AWM, 'sendPrompt', { sessionId: 'writer', prompt: 'edit now' })).rejects.toThrow(/claim-only/);
    expect(stripOwnerControlledMetadata({ awmClaimOnly: null, phase: 'x' })).toEqual({ phase: 'x' });

    // Only the settle of the exact queued claim prompt lifts the gate, before the owner hears it.
    const gated: Array<Promise<boolean>> = [];
    const emit = vi.fn(() => { gated.push(stored('writer').then((g) => g !== undefined)); });
    setOwnedSessionEventSink({ hasListeners: () => true, emit });
    const settle = async (type: string, queuedPromptId?: string) => {
      const n = emit.mock.calls.length;
      stateListener!({ type: 'session:started', sessionId: 'writer' });
      stateListener!({ type, sessionId: 'writer' }, queuedPromptId);
      await vi.waitFor(() => expect(emit.mock.calls.length).toBe(n + 1));
    };
    await settle('session:waiting', 'q-1');
    await settle('session:error', 'q-other');
    await settle('session:completed');
    expect(await stored('writer')).toBeDefined();
    await expect(claimOnlyPreToolDecision('writer', 'Edit', {})).resolves.toMatchObject(denied);
    await settle('session:completed', 'q-1');
    expect(await Promise.all(gated)).toEqual([true, true, true, false]);
    await expect(claimOnlyPreToolDecision('writer', 'Edit', {})).resolves.toBeNull();
    expect(await stored('writer-lost')).toBeDefined();
  }

  afterEach(() => {
    setOwnedSessionEventSink(null);
    dbQuery.mockReset();
    _forgetClaimOnlyGates();
    for (const id of Object.keys(writers)) sessions.delete(id);
  });

  it('gates one claim turn atomically and lifts it only on its exact settle, on PGLite', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = mkdtempSync(join(tmpdir(), 'claim-only-'));
    const pglite = new PGlite({ dataDir: dir });
    try {
      await pglite.query('CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, status TEXT, metadata JSONB)');
      await pglite.query('CREATE TABLE queued_prompts (id TEXT, session_id TEXT, status TEXT)');
      await exerciseClaimOnly((sql, binds) => pglite.query(sql, binds) as Promise<{ rows: any[] }>);
    } finally {
      await pglite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('gates one claim turn atomically and lifts it only on its exact settle, on SQLite', async () => {
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE ai_sessions (id TEXT PRIMARY KEY, status TEXT, metadata TEXT)');
      db.exec('CREATE TABLE queued_prompts (id TEXT, session_id TEXT, status TEXT)');
      await exerciseClaimOnly(async (statement, params = []) => {
        const { sql, binds } = translateAndBind(statement, params);
        const prepared = db.prepare(sql);
        if (prepared.reader) return { rows: prepared.all(binds) as any[] };
        prepared.run(binds);
        return { rows: [] };
      });
    } finally {
      db.close();
    }
  });
});

describe('ownership helpers', () => {
  it('suppresses the parent re-drive for opted-out or owner-routed children only', () => {
    expect(isParentNotificationSuppressed({ notifyParent: false })).toBe(true);
    expect(isParentNotificationSuppressed(owner(ME, 'k', { routeChildUpdatesToOwner: true }))).toBe(true);
    expect(isParentNotificationSuppressed(JSON.stringify(owner(ME, 'k', { routeChildUpdatesToOwner: true })))).toBe(true);
    expect(isParentNotificationSuppressed(owner(ME))).toBe(false);
    expect(isParentNotificationSuppressed({})).toBe(false);
  });

  it('strips owner-controlled keys from renderer metadata writes', () => {
    expect(stripOwnerControlledMetadata({ ...owner(ME), ownerMetadata: {}, sessionDirective: 'd', phase: 'p' })).toEqual({
      sessionDirective: 'd',
      phase: 'p',
    });
  });
});

describe('owned usage', () => {
  it('counts lifetime usage of sessions active in the window, per key', () => {
    const since = 1_000;
    const report = summarizeOwnedUsage(
      [
        {
          sessionId: 'a',
          key: 'ada',
          lastActivity: 1_500,
          metadata: { tokenUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUSD: 0.5, cacheReadInputTokens: 4_000, cacheCreationInputTokens: 500 } },
        },
        { sessionId: 'b', key: 'ada', lastActivity: 999, metadata: { tokenUsage: { inputTokens: 999, outputTokens: 999, totalTokens: 1998 } } },
        { sessionId: 'c', key: 'bob', lastActivity: 2_000, metadata: JSON.stringify({ tokenUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }) },
        { sessionId: 'd', key: 'ada', lastActivity: 3_000, metadata: {} },
      ],
      { since }
    );
    // Rows written before the cache fields existed read them as 0.
    expect(report.totals).toEqual({
      inputTokens: 107,
      outputTokens: 23,
      totalTokens: 130,
      costUSD: 0.5,
      cacheReadInputTokens: 4_000,
      cacheCreationInputTokens: 500,
      allTokens: 4_630,
    });
    expect(report.sessions.map((s) => s.sessionId)).toEqual(['a', 'c', 'd']);
    expect(summarizeOwnedUsage([
      { sessionId: 'a', key: 'ada', lastActivity: 1_500, metadata: { tokenUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
      { sessionId: 'c', key: 'bob', lastActivity: 2_000, metadata: { tokenUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } },
    ], { since, key: 'bob' }).totals.totalTokens).toBe(10);
  });
});

describe('owned-session query on both live backends', () => {
  const rows: Array<[string, string, string, string]> = [
    ['owned', WS, 'session', JSON.stringify(owner(ME))],
    ['foreign', WS, 'session', JSON.stringify(owner('com.other'))],
    ['elsewhere', '/ws/other', 'session', JSON.stringify(owner(ME))],
    ['unowned', WS, 'session', JSON.stringify({ phase: 'x' })],
    ['nullmeta', WS, 'session', 'null'],
  ];
  const ddl = (json: string, bool: string, ts: string) => `CREATE TABLE ai_sessions (
    id TEXT PRIMARY KEY, workspace_id TEXT, session_type TEXT, title TEXT, status TEXT,
    parent_session_id TEXT, created_by_session_id TEXT, is_archived ${bool},
    created_at ${ts}, updated_at ${ts}, last_activity ${ts}, metadata ${json})`;
  let dir: string;
  let pglite: any;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    dir = mkdtempSync(join(tmpdir(), 'owned-sessions-'));
    pglite = new PGlite({ dataDir: dir });
    await pglite.query(ddl('JSONB', 'BOOLEAN', 'TIMESTAMPTZ'));
    for (const [id, ws, type, md] of rows) {
      await pglite.query(
        `INSERT INTO ai_sessions (id, workspace_id, session_type, is_archived, created_at, updated_at, metadata)
         VALUES ($1, $2, $3, FALSE, NOW(), NOW(), $4::jsonb)`,
        [id, ws, type, md]
      );
    }
  }, 30_000);

  afterAll(async () => {
    await pglite?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Workspace and archive filtering happen in JS (identity-aware spelling
  // match; archived rows still count toward usage), so SQL selects by owner.
  it('selects only this extension\'s sessions on PGLite', async () => {
    const { rows: out } = await pglite.query(OWNED_SESSIONS_SQL, [ME]);
    expect(out.map((r: any) => r.id).sort()).toEqual(['elsewhere', 'owned']);
  });

  async function exerciseAutoArchive(
    query: (sql: string, binds?: unknown[]) => Promise<{ rows: Array<{ metadata: unknown }> }>,
  ) {
    const sessionId = 'archive-timer';
    const metadata = { ...owner(ME), autoArchiveCompletedAt: 42 };
    sessions.set(sessionId, { id: sessionId, workspacePath: WS, metadata });
    await query(`INSERT INTO ai_sessions (id, workspace_id, status, metadata) VALUES ($1, $2, 'running', $3::jsonb)`,
      [sessionId, WS, JSON.stringify(metadata)]);
    dbQuery.mockReset().mockImplementation(query);
    try {
      const read = async () => {
        const { rows } = await query('SELECT metadata FROM ai_sessions WHERE id = $1', [sessionId]);
        const value = rows[0].metadata;
        return typeof value === 'string' ? JSON.parse(value) : value as typeof metadata;
      };
      const set = (minutes: number) => dispatchExtensionSessionsOp(scope, 'setAutoArchive', { sessionId, minutes });

      await set(30);
      let stored = await read();
      expect(stored).toMatchObject({ ...owner(ME), autoArchiveAfterMinutes: 30 });
      expect(stored.autoArchiveCompletedAt ?? null).toBeNull();

      await query("UPDATE ai_sessions SET status = 'idle' WHERE id = $1", [sessionId]);
      const start = Date.now();
      await set(30);
      stored = await read();
      expect(stored.autoArchiveCompletedAt).toBeGreaterThanOrEqual(start);
      expect(stored.autoArchiveCompletedAt).toBeLessThanOrEqual(Date.now());

      await set(0);
      stored = await read();
      expect(stored).toMatchObject({ ...owner(ME), autoArchiveAfterMinutes: 0 });
      expect(stored.autoArchiveCompletedAt ?? null).toBeNull();
    } finally {
      dbQuery.mockReset();
      sessions.delete(sessionId);
      await query('DELETE FROM ai_sessions WHERE id = $1', [sessionId]);
    }
  }

  it('updates the timer atomically against session status on PGLite', async () => {
    await exerciseAutoArchive((sql, binds) => pglite.query(sql, binds));
  });

  it('updates the timer atomically against session status on SQLite', async () => {
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(':memory:');
    try {
      db.exec(ddl('TEXT', 'INTEGER', 'TEXT'));
      await exerciseAutoArchive(async (statement, params = []) => {
        const { sql, binds } = translateAndBind(statement, params);
        const prepared = db.prepare(sql);
        if (prepared.reader) return { rows: prepared.all(binds) as Array<{ metadata: unknown }> };
        prepared.run(binds);
        return { rows: [] };
      });
    } finally {
      db.close();
    }
  });

  // Without an index on the owner path every call parsed the metadata of every
  // session: 365 calls, 20.1s of SQLite worker time in 27 minutes (NIM-7870).
  it('seeks the owner index on SQLite, created by the shipping migration', async () => {
    const { readFileSync } = await import('fs');
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(':memory:');
    try {
      db.exec(ddl('TEXT', 'INTEGER', 'TEXT'));
      db.exec(readFileSync(join(__dirname, '../../../database/sqlite/schemas/0057_ai_sessions_owner_extension_index.sql'), 'utf8'));
      const { sql, binds } = translateAndBind(OWNED_SESSIONS_SQL, [ME]);
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(binds) as Array<{ detail: string }>)
        .map((r) => r.detail).join(' | ');
      expect(plan).toMatch(/SEARCH s USING INDEX idx_ai_sessions_owner_extension\b/);
    } finally {
      db.close();
    }
  });

  it('seeks the owner index on PGLite, created by the worker.js mirror', async () => {
    const { readFileSync } = await import('fs');
    const worker = readFileSync(join(__dirname, '../../../database/worker.js'), 'utf8');
    const create = /CREATE INDEX IF NOT EXISTS idx_ai_sessions_owner_extension[^;]*;/.exec(worker)?.[0];
    expect(create).toBeDefined();
    await pglite.query(create!);
    await pglite.query('SET enable_seqscan = off');
    try {
      const { rows: plan } = await pglite.query(`EXPLAIN ${OWNED_SESSIONS_SQL}`, [ME]);
      expect(plan.map((r: any) => r['QUERY PLAN']).join('\n')).toMatch(/idx_ai_sessions_owner_extension/);
    } finally {
      await pglite.query('RESET enable_seqscan');
    }
  });

  it('selects only this extension\'s sessions on SQLite', async () => {
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(':memory:');
    try {
      db.exec(ddl('TEXT', 'INTEGER', 'TEXT'));
      const insert = db.prepare(
        `INSERT INTO ai_sessions (id, workspace_id, session_type, is_archived, created_at, updated_at, metadata) VALUES (?, ?, ?, 0, '2026-09-28T00:00:00Z', '2026-09-28T00:00:00Z', ?)`
      );
      for (const r of rows) insert.run(...r);
      const { sql, binds } = translateAndBind(OWNED_SESSIONS_SQL, [ME]);
      const out = db.prepare(sql).all(binds) as Array<{ id: string }>;
      expect(out.map((r) => r.id).sort()).toEqual(['elsewhere', 'owned']);
    } finally {
      db.close();
    }
  });
});
