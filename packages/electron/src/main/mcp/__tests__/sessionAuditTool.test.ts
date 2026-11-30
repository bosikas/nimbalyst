import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Database } from 'better-sqlite3';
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
    CREATE TABLE ai_transcript_events (
      id INTEGER PRIMARY KEY, session_id TEXT, sequence INTEGER,
      event_type TEXT, created_at TEXT, subagent_id TEXT, payload TEXT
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
    const addEvent = db.prepare('INSERT INTO ai_transcript_events VALUES (?, ?, ?, ?, ?, ?, ?)');
    addEvent.run(1, 'mine', 1, 'user_message', new Date(now + 1).toISOString(), null,
      JSON.stringify({ text: 'private user prompt' }));
    addEvent.run(2, 'mine', 2, 'tool_call', new Date(now + 1_000).toISOString(), null,
      JSON.stringify({ toolName: 'exec_command', status: 'error', result: 'ENOENT private workspace path' }));
    addEvent.run(3, 'mine', 3, 'tool_call', new Date(now + 2_000).toISOString(), 'nested-provider-agent',
      JSON.stringify({ toolName: 'exec_command', status: 'error', result: 'ENOSPC' }));

    const output = await auditRecentSessions('/workspace');
    expect(output).not.toContain('private');
    expect(JSON.parse(output)).toMatchObject({
      sessionsScanned: 1,
      topErrors: [{ kind: 'missing_path', affectedSessions: 1, elapsedAfterFirstErrorMs: 4_000,
        example: { errorEventId: 2, sessionLink: 'nimbalyst://session/mine' } }],
      biggestTurns: [{ sessionId: 'mine', totalTokens: 100, promptEventId: 1 }],
      slowestTurns: [{ sessionId: 'mine', elapsedMs: 5_000 }],
    });
  });

  it('reports the evidence cap even when the scanned tail has no matching events', async () => {
    insertSession('mine', '/workspace');
    const at = new Date(now).toISOString();
    db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 501)
      INSERT INTO ai_transcript_events SELECT n, 'mine', n, 'assistant_message', ?, NULL, '{}' FROM seq`).run(at);
    expect(JSON.parse(await auditRecentSessions('/workspace'))).toMatchObject({
      sessionsWithTruncatedEvidence: 1, turnsScanned: 0,
    });
  });
});
