import { describe, expect, it, vi } from 'vitest';
import { buildSessionAudit, type AuditEvent } from '../sessionAudit';
import { turnTokenUsage } from '../../services/ai/sessionAuditMetrics';

vi.mock('../../database/initialize', () => ({ getDatabase: vi.fn() }));

const start = Date.parse('2026-01-01T10:00:00Z');
const session = { id: 'a', provider: 'openai-codex', model: 'test-model', status: 'idle' };
const event = (id: number, event_type: AuditEvent['event_type'], offset: number, fields?: Partial<AuditEvent>): AuditEvent =>
  ({ id, event_type, created_at: new Date(start + offset).toISOString(), ...fields });
const usage = { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 200, cacheCreationInputTokens: 40 };

describe('session audit', () => {
  it('counts recurring failures once per affected turn for token totals and gives blockers priority', () => {
    const report = buildSessionAudit([
      {
        session,
        events: [
          event(1, 'user_message', 1),
          event(2, 'tool_call', 100, { tool_name: 'exec_command', error_text: 'ENOENT /secret/path' }),
          event(3, 'tool_call', 200, { tool_name: 'exec_command', error_text: 'ENOENT /another/path' }),
          event(4, 'user_message', 500), // an injected prompt in the same live turn
        ],
        metrics: [{ sessionId: 'a', provider: session.provider, startedAt: start, finishedAt: start + 900, usage }],
      },
      {
        session: { ...session, id: 'b', status: 'error' },
        events: [
          event(6, 'user_message', 1),
          event(7, 'system_message', 300, { error_text: 'Rate limit reached' }),
        ],
        metrics: [{ sessionId: 'b', provider: session.provider, startedAt: start, finishedAt: start + 400, errorKind: 'rate_limit' }],
      },
    ], 5);
    expect(report.topErrors).toMatchObject([
      { kind: 'rate_limit', occurrences: 1, blockedTurns: 1, example: { errorMessageId: 7, outcome: 'blocked' } },
      { kind: 'missing_path', occurrences: 2, repeatsInTurn: 1, laterCompletedTurns: 1,
        tokensOnAffectedTurns: 270, elapsedAfterFirstErrorMs: 800, example: { promptMessageId: 1, errorMessageId: 2 } },
    ]);
    expect(report.biggestTurns).toMatchObject([{ sessionId: 'a', elapsedMs: 900, totalTokens: 270 }]);
    expect(report.slowestTurns.map(turn => turn.sessionId)).toEqual(['a', 'b']);
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });

  it('only uses historical token values with known per-turn semantics and leaves unfinished duration missing', () => {
    const events = [
      event(1, 'user_message', 0),
      event(2, 'turn_ended', 3_000, { usage_json: JSON.stringify(usage) }),
      event(3, 'user_message', 5_000),
    ];
    const report = buildSessionAudit([
      { session, events, metrics: [] },
      { session: { ...session, id: 'b', provider: 'claude-code' }, events, metrics: [] },
    ], 5);
    expect(report.turnsScanned).toBe(4);
    expect(report.turnsWithMeasuredElapsedTime).toBe(2);
    expect(report.biggestTurns).toMatchObject([{ sessionId: 'b', totalTokens: 270 }]);
  });

  it('splits deltas without counting cached tokens twice or using a reset counter', () => {
    expect(turnTokenUsage(usage, { ...usage, inputTokens: 20, cacheReadInputTokens: 250 })).toEqual({
      inputTokens: 10, outputTokens: 0, cacheReadInputTokens: 50, cacheCreationInputTokens: 0,
    });
    expect(turnTokenUsage(usage, { ...usage, inputTokens: 0, outputTokens: 100 })).toBeUndefined();
    expect(turnTokenUsage(usage, usage)).toBeUndefined();
  });
});
