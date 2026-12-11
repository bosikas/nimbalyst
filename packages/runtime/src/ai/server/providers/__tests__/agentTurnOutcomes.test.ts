// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { AgentProtocolTranscriptAdapter } from '../agentProtocol/AgentProtocolTranscriptAdapter';
import { ClaudeCodeTranscriptAdapter } from '../claudeCode/ClaudeCodeTranscriptAdapter';
import { detectResultChunkErrorFlags, extractResultChunkErrorMessage } from '../claudeCode/resultChunkUtils';

it.each(['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])('reports %s instead of success', stopReason => {
  const adapter = new AgentProtocolTranscriptAdapter(null, 'session');
  expect(adapter.processEvent({ type: 'complete', metadata: { stopReason } })[0].kind).toBe('error');
});

it('ignores status-like digits outside Claude errors', () => {
  const message = extractResultChunkErrorMessage({ errors: ['Limit reached'], duration_ms: 4019 });
  expect(message).toBe('Limit reached');
  expect(detectResultChunkErrorFlags(message).isAuthError).toBe(false);
});

it('keeps the last Claude step separate from cumulative usage', () => {
  const emit = vi.fn();
  const adapter = new ClaudeCodeTranscriptAdapter({ emit } as never, 'session');
  adapter.turnEnded({ input_tokens: 300 }, undefined, { input_tokens: 0, cache_read_input_tokens: 50 });
  expect(emit.mock.calls[0][0]).toMatchObject({
    contextFill: { totalContextTokens: 50 }, cumulativeUsage: { inputTokens: 300 },
  });
});

it('reports a truncated Claude result even when is_error is false', () => {
  const result = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'max_tokens', result: 'Partial' };
  const adapter = new ClaudeCodeTranscriptAdapter(null, 'session');
  expect(adapter.processChunk(result)[0].kind).toBe('error');
  expect(extractResultChunkErrorMessage(result)).toContain('token limit');
});
