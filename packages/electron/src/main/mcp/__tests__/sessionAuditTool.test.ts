// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Database } from 'better-sqlite3';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditRecentSessions } from '../sessionAuditTool';
import { recordSessionAuditTurn } from '../../services/ai/sessionAuditMetrics';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../database/initialize', () => ({ getDatabase: () => ({ query }) }));

type TestDatabase = Pick<Database, 'exec' | 'prepare' | 'close'>;
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => TestDatabase;
};
let db: TestDatabase;
let now: number;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  now = Date.now() - 10_000;
  db.exec(`
    CREATE TABLE ai_sessions (
      id TEXT PRIMARY KEY, workspace_id TEXT, provider TEXT, model TEXT, status TEXT,
      session_type TEXT, is_archived INTEGER, last_activity TEXT, updated_at TEXT
    );
    CREATE TABLE ai_agent_messages (
      id INTEGER PRIMARY KEY, session_id TEXT, source TEXT, direction TEXT,
      created_at TEXT, metadata TEXT, content TEXT, hidden INTEGER
    );
  `);
  db.exec(readFileSync(new URL('../../database/sqlite/schemas/0056_session_audit_turns.sql', import.meta.url), 'utf8'));
  query.mockImplementation(async (sql: string, args: Array<string | number | null>) => ({
    rows: db.prepare(sql).all(Object.fromEntries(args.map((value, index) => [`$${index + 1}`, value]))),
  }));
});
afterEach(() => {
  db.close();
  query.mockReset();
});

function insertSession(id: string, workspace: string, options: { archived?: number; type?: string } = {}) {
  db.prepare('INSERT INTO ai_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, workspace, 'openai-codex', 'test-model', 'idle', options.type ?? 'session',
    options.archived ?? 0, new Date(now).toISOString(), new Date(now).toISOString(),
  );
}

describe('audit_sessions data access', () => {
  function reviewFixture() {
    insertSession('mine', '/workspace');
    db.exec('ALTER TABLE ai_agent_messages ADD COLUMN message_kind TEXT; ALTER TABLE ai_agent_messages ADD COLUMN searchable_text TEXT;');
    const insert = db.prepare('INSERT INTO ai_agent_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    return (id: number, kind: string | null, content: string, search: string | null, hidden = 0) =>
      insert.run(id, 'mine', 'openai-codex', kind === 'user' ? 'input' : 'output',
        new Date(now + id).toISOString(), '{"transport":"app-server"}', content, hidden, kind, search);
  }

  it('covers an entire snapshot in order, preserving earlier evidence when new messages arrive', async () => {
    const add = reviewFixture();
    add(1, 'user', 'Verify the migration', 'Verify the migration');
    for (let id = 2; id < 32; id++) add(id, 'assistant', '{}', 'progress');
    add(32, 'assistant', 'claim', 'All checks passed');
    add(33, 'system', JSON.stringify({ method: 'error', params: { message: 'ENOENT private workspace' } }), 'A file is missing');
    const correction = 'Additional context. '.repeat(30) + 'The migration still fails';
    add(34, 'user', 'correction', correction);
    const first = JSON.parse(await auditRecentSessions('/workspace', { report: 'review', sessionId: 'mine' }));
    expect(first).toMatchObject({ scannedRows: 32, next: { afterMessageId: 32, throughMessageId: 34 } });
    expect(first.messages.at(-1)).toMatchObject({ id: 32, cue: { kind: 'completion_claim' } });
    add(35, 'user', 'later', 'later');
    const last = JSON.parse(await auditRecentSessions('/workspace', first.next));
    expect(last).toMatchObject({ scannedRows: 2, next: null, messages: [{ id: 33 }, { id: 34, cue: { kind: 'possible_correction' } }],
      signals: [{ messageId: 33, failure: 'missing_path' }] });
    expect(last.messages[1].cue.excerpt).toContain('still fails');
  });

  it('passes over protocol noise and distinguishes automated inputs from owner corrections', async () => {
    const add = reviewFixture();
    for (let id = 1; id <= 500; id++) add(id, 'meta', '{"frame":"noise"}', null);
    add(501, 'user', 'automated', '[System: you missed this]');
    const report = JSON.parse(await auditRecentSessions('/workspace', { report: 'review', sessionId: 'mine' }));
    expect(report).toMatchObject({ scannedRows: 501, next: null, messages: [{ id: 501, kind: 'coordination' }] });
    expect(report.metadataRanges).toEqual([[1, 500]]);
    expect(report.messages[0].cue).toBeUndefined();
  });

  it('bounds large evidence, preserves Unicode offsets and isolates hidden rows and other workspaces', async () => {
    const add = reviewFixture();
    const body = '🦊'.repeat(40000);
    add(1, 'tool', body, null);
    add(2, 'assistant', 'hidden-value', 'hidden-value', 1);
    add(3, null, JSON.stringify({ method: 'item/completed', params: { item: { type: 'reasoning', text: 'private reasoning envelope' } } }), null);
    const args = { report: 'review' as const, sessionId: 'mine' };
    const output = await auditRecentSessions('/workspace', args);
    expect(output.length).toBeLessThan(1600);
    expect(output).not.toContain('hidden-value');
    expect(output).not.toContain('private reasoning envelope');
    expect(JSON.parse(output)).toMatchObject({ next: null, hiddenRanges: [[2, 2]], messages: [
      { id: 1, savedChars: 40000, providerAnalysisSkipped: true }, { id: 3, evidenceUnavailable: true },
    ] });
    const detail = JSON.parse(await auditRecentSessions('/workspace', { ...args, messageId: 1 }));
    expect(detail).toMatchObject({ nextOffset: 1200, chars: 40000, excerpt: '🦊'.repeat(1200) });
    expect(JSON.parse(await auditRecentSessions('/workspace', { ...args, messageId: 1, offset: 39999 })))
      .toMatchObject({ nextOffset: null, excerpt: '🦊' });
    for (const messageId of [2, 3]) await expect(auditRecentSessions('/workspace', { ...args, messageId })).rejects.toThrow('No visible evidence');
    await expect(auditRecentSessions('/another', args)).rejects.toThrow('Session not found');
    await expect(auditRecentSessions('/another', { ...args, messageId: 1 })).rejects.toThrow('Session not found');
    await expect(auditRecentSessions('/workspace', { ...args, afterMessageId: 1 })).rejects.toThrow('returned together');
  });

  it('recovers visible requests on old rows that have no search projection', async () => {
    const add = reviewFixture();
    add(1, 'user', 'Inspect the original request', null);
    db.exec('UPDATE ai_agent_messages SET message_kind = NULL');
    const args = { report: 'review' as const, sessionId: 'mine' };
    const page = JSON.parse(await auditRecentSessions('/workspace', args));
    expect(page.messages).toMatchObject([{ kind: 'user', excerpt: 'Inspect the original request' }]);
    expect(JSON.parse(await auditRecentSessions('/workspace', { ...args, messageId: 1 })))
      .toMatchObject({ representation: 'visible', excerpt: 'Inspect the original request' });
  });

  it('moves the cursor to the last emitted row when dense excerpts hit the byte budget', async () => {
    const add = reviewFixture();
    const text = '🦊'.repeat(150) + ' verified';
    for (let id = 1; id <= 40; id++) add(id, 'assistant', text, text);
    let args = { report: 'review' as const, sessionId: 'mine' };
    const seen: number[] = [];
    for (;;) {
      const output = await auditRecentSessions('/workspace', args);
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(8000);
      const report = JSON.parse(output);
      seen.push(...report.messages.map((row: { id: number }) => row.id));
      if (!report.next) break;
      expect(report.next.afterMessageId).toBe(seen.length);
      args = report.next;
    }
    expect(seen).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('reads PostgreSQL booleans, JSON metadata and bigint cursors on PGlite', async () => {
    const pg = new PGlite();
    try {
      await pg.exec(`
        CREATE TABLE ai_sessions (id TEXT, workspace_id TEXT, provider TEXT);
        CREATE TABLE ai_agent_messages (id BIGSERIAL PRIMARY KEY, session_id TEXT, created_at TIMESTAMPTZ DEFAULT now(),
          source TEXT, direction TEXT, content TEXT, hidden BOOLEAN, metadata JSONB, searchable_text TEXT, message_kind TEXT);
        INSERT INTO ai_sessions VALUES ('mine', '/workspace', 'openai-codex');
        INSERT INTO ai_agent_messages (session_id, source, direction, content, hidden, metadata, searchable_text, message_kind)
          SELECT 'mine','openai-codex','input','Inspect',FALSE,'{}'::jsonb,'Inspect','user' FROM generate_series(1,33);
      `);
      query.mockImplementation((sql, args) => pg.query(sql, args));
      const first = JSON.parse(await auditRecentSessions('/workspace', { report: 'review', sessionId: 'mine' }));
      const last = JSON.parse(await auditRecentSessions('/workspace', first.next));
      expect(last).toMatchObject({ scannedRows: 1, next: null, messages: [{ id: 33, excerpt: 'Inspect' }] });
      expect(JSON.parse(await auditRecentSessions('/workspace', { report: 'review', sessionId: 'mine', messageId: 33 })))
        .toMatchObject({ excerpt: 'Inspect', nextOffset: null });
    } finally { await pg.close(); }
  });

  it('ranks measured turns and errors without leaking transcript content or crossing workspace boundaries', async () => {
    insertSession('mine', '/workspace');
    insertSession('other', '/other-workspace');
    insertSession('archived', '/workspace', { archived: 1 });
    insertSession('coordinator', '/workspace', { type: 'workstream' });
    for (const id of ['mine', 'other', 'archived', 'coordinator']) {
      await recordSessionAuditTurn({
        sessionId: id, provider: 'openai-codex', startedAt: now, finishedAt: now + 5_000,
        usage: { inputTokens: 10, outputTokens: 10, cacheReadInputTokens: 80, cacheCreationInputTokens: 0 },
      });
    }
    const addMessage = db.prepare('INSERT INTO ai_agent_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    addMessage.run(1, 'mine', 'openai-codex', 'input', new Date(now + 1).toISOString(), null, 'private user prompt', 0);
    addMessage.run(2, 'mine', 'openai-codex', 'output', new Date(now + 1_000).toISOString(),
      JSON.stringify({ transport: 'app-server' }),
      JSON.stringify({ method: 'error', params: { message: 'ENOENT private workspace path' } }), 0);

    const output = await auditRecentSessions('/workspace');
    expect(output).not.toContain('private');
    expect(JSON.parse(output)).toMatchObject({
      sessionsScanned: 1,
      topErrors: [{ kind: 'missing_path', affectedSessions: 1, elapsedAfterFirstErrorMs: 4_000,
        example: { errorMessageId: 2, sessionLink: 'nimbalyst://session/mine' } }],
      biggestTurns: [{ sessionId: 'mine', totalTokens: 100, promptMessageId: 1 }],
      slowestTurns: [{ sessionId: 'mine', elapsedMs: 5_000 }],
    });
  });

  it('estimates saved Vibe output and flags repeated waits and messages without leaking their content', async () => {
    insertSession('mine', '/workspace');
    db.prepare("UPDATE ai_sessions SET provider = 'mistral-vibe' WHERE id = 'mine'").run();
    const add = db.prepare('INSERT INTO ai_agent_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    let id = 0;
    const save = (direction: 'input' | 'output', content: string, metadata: object | null = null) => {
      id++;
      add.run(id, 'mine', 'mistral-vibe', direction, new Date(now + id).toISOString(), JSON.stringify(metadata), content, 0);
    };
    const update = (value: object, metadata?: object) => save('output', JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: { update: value },
    }), metadata);
    save('input', 'private user prompt');
    for (const toolCallId of ['first', 'second']) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private status update' } }, { streamedAssistantText: true });
      update({ sessionUpdate: 'tool_call', title: 'self.wait', toolCallId, rawInput: { seconds: 1 } });
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: 'private command output' });
    }

    const output = await auditRecentSessions('/workspace', { report: 'activity' });
    expect(output).not.toContain('private');
    const report = JSON.parse(output);
    expect(report.activity).toMatchObject({
      assistant: { count: 2, repeatedCount: 1 },
      tool: { count: 2, outputs: 2, repeatedCalls: 1, waits: 2, repeatedWaits: 1, repeatedCount: 1 },
      topToolsByOutput: [{ tool: 'self.wait', count: 2 }],
      topTurnsByRepeatedMessages: [{ sessionId: 'mine' }],
    });
    expect(report.activity.tool.estimatedTokens).toBeGreaterThan(0);
    expect(report.activity.tool.estimatedTokens).toBe(2 * report.activity.tool.repeatedEstimatedTokens);

    update({ sessionUpdate: 'tool_call', title: 'bash', toolCallId: 'shell', rawInput: { command: 'cat missing' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed',
      rawOutput: { stdout: '', stderr: 'cat: private-name: No such file or directory' } });
    const overview = await auditRecentSessions('/workspace');
    expect(overview).not.toContain('private-name');
    expect(JSON.parse(overview).topErrors).toMatchObject([{ kind: 'missing_path', tool: 'bash', occurrences: 1 }]);
  });

  it('reports the evidence cap even when the scanned tail has no matching events', async () => {
    insertSession('mine', '/workspace');
    const at = new Date(now).toISOString();
    db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1001)
      INSERT INTO ai_agent_messages SELECT n, 'mine', 'openai-codex', 'output', ?, NULL, '{}', 0 FROM seq`).run(at);
    expect(JSON.parse(await auditRecentSessions('/workspace'))).toMatchObject({
      sessionsWithTruncatedEvidence: 1, turnsScanned: 0,
    });
  });
});
