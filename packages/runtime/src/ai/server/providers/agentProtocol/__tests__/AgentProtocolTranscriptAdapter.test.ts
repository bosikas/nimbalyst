// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { AgentProtocolTranscriptAdapter } from '../AgentProtocolTranscriptAdapter';

describe('AgentProtocolTranscriptAdapter tool error propagation', () => {
  it('emits error status and isError: true for failed tool results', () => {
    const emit = vi.fn();
    const adapter = new AgentProtocolTranscriptAdapter({ emit }, 'sess-1');

    adapter.processEvent({
      type: 'tool_result',
      toolResult: {
        id: 'call-fail-1',
        name: 'Bash',
        result: { success: false, status: 'failed', output: 'exit 1' },
      },
    });
    adapter.processEvent({
      type: 'tool_call',
      toolCall: {
        id: 'call-fail-2',
        name: 'Edit',
        arguments: { file_path: 'a.ts' },
        result: { success: false, error: 'old_string not found' },
      },
    });
    adapter.processEvent({
      type: 'tool_result',
      toolResult: {
        id: 'call-ok-1',
        name: 'Read',
        result: { success: true, status: 'completed', output: 'ok' },
      },
    });

    const completed = emit.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'tool_call_completed');

    expect(completed).toEqual([
      expect.objectContaining({
        providerToolCallId: 'call-fail-1',
        status: 'error',
        isError: true,
      }),
      expect.objectContaining({
        providerToolCallId: 'call-fail-2',
        status: 'error',
        isError: true,
      }),
      expect.objectContaining({
        providerToolCallId: 'call-ok-1',
        status: 'completed',
        isError: false,
      }),
    ]);
  });
});
