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
