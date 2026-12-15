// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { OpenCodeRawParser } from '../OpenCodeRawParser';
import { TranscriptRuntime } from '../../TranscriptRuntime';
import type { ParseContext } from '../IRawMessageParser';
import type { RawMessage } from '../../TranscriptTransformer';

function context(): ParseContext {
  return {
    sessionId: 'nim-session-1',
    hasToolCall: () => false,
    hasSubagent: () => false,
    findByProviderToolCallId: vi.fn(async () => null),
    findActiveToolCallByRawProviderId: vi.fn(async () => null),
  };
}

function message(event: Record<string, unknown>): RawMessage {
  return {
    id: 1,
    sessionId: 'nim-session-1',
    source: 'opencode',
    direction: 'output',
    content: JSON.stringify(event),
    createdAt: new Date('2026-09-21T00:00:00Z'),
    hidden: true,
  };
}

describe('OpenCodeRawParser native permissions', () => {
  it('joins reasoning fragments across live batches and keeps the answer separate on replay', async () => {
    const rows: RawMessage[] = [];
    const runtime = () => new TranscriptRuntime({
      getMessages: async (_, afterId = 0) => rows.filter(row => row.id > afterId),
    });
    const live = runtime();
    for (const [partType, delta] of [['reasoning', 'Check '], ['reasoning', 'files'], ['text', 'All '], ['text', 'done']]) {
      rows.push({ ...message({
        type: 'message.part.delta',
        properties: { messageID: 'a', partID: partType, partType, field: 'text', delta },
      }), id: rows.length + 1 });
      await live.processNewMessages('nim-session-1', 'opencode');
    }
    for (const transcript of [live, runtime()]) {
      const events = await transcript.getCanonicalEvents('nim-session-1', 'opencode');
      expect(events.filter(e => e.eventType === 'assistant_message')).toMatchObject([
        { payload: { thinking: 'Check files' } },
        { searchableText: 'All done' },
      ]);
    }
  });

  it('uses the original reasoning part when a resumed stream has an untagged delta', async () => {
    const parser = new OpenCodeRawParser();
    await parser.parseMessage(message({
      type: 'message.part.updated', properties: { part: { type: 'reasoning', id: 'p' } },
    }), context());
    const events = await parser.parseMessage(message({
      type: 'message.part.delta', properties: { messageID: 'a', partID: 'p', field: 'text', delta: 'continued' },
    }), context());
    expect(events).toMatchObject([{ type: 'assistant_message', text: '', thinking: 'continued', streamChunk: true }]);
  });

  it('keeps reasoning out of the worker reply across transcript batches', async () => {
    const events = await new OpenCodeRawParser().parseMessage(message({
      type: 'message.part.delta',
      properties: { messageID: 'a', partType: 'reasoning', field: 'text', delta: 'thinking' },
    }), context());
    expect(events).toMatchObject([{ type: 'assistant_message', text: '', thinking: 'thinking' }]);
  });

  it('projects a live permission.asked request into a durable ToolPermission call', async () => {
    const parser = new OpenCodeRawParser();
    const descriptors = await parser.parseMessage(
      message({
        type: 'permission.asked',
        properties: {
          id: 'permission-1',
          sessionID: 'oc-session-1',
          permission: 'external_directory',
          patterns: ['/tmp/*'],
          always: ['/tmp/*'],
          metadata: { path: '/tmp/scratch.txt' },
        },
      }),
      context()
    );

    expect(descriptors).toEqual([
      expect.objectContaining({
        type: 'tool_call_started',
        toolName: 'ToolPermission',
        providerToolCallId: 'permission-1',
        arguments: expect.objectContaining({
          requestId: 'permission-1',
          toolName: 'external_directory',
          pattern: 'OpenCode(external_directory:/tmp/*)',
          suppressAlwaysAllowRule: false,
        }),
      }),
    ]);
  });

  it('normalizes the generated-SDK request shape and suppresses reusable scopes without always patterns', async () => {
    const parser = new OpenCodeRawParser();
    const descriptors = await parser.parseMessage(
      message({
        type: 'permission.updated',
        properties: {
          id: 'permission-2',
          sessionID: 'oc-session-1',
          type: 'bash',
          pattern: 'git status',
          title: 'Run git status',
          metadata: {},
        },
      }),
      context()
    );

    expect(descriptors[0]).toMatchObject({
      type: 'tool_call_started',
      providerToolCallId: 'permission-2',
      arguments: {
        toolName: 'bash',
        rawCommand: 'Run git status',
        suppressAlwaysAllowRule: true,
      },
    });
  });

  it.each([
    [
      {
        permissionID: 'permission-1',
        sessionID: 'oc-session-1',
        response: 'always',
      },
      'completed',
      { decision: 'allow', scope: 'always' },
    ],
    [
      { requestID: 'permission-2', sessionID: 'oc-session-1', reply: 'reject' },
      'error',
      { decision: 'deny', scope: 'once' },
    ],
  ])('completes permission cards for both reply shapes', async (properties, status, result) => {
    const parser = new OpenCodeRawParser();
    const descriptors = await parser.parseMessage(message({ type: 'permission.replied', properties }), context());

    expect(descriptors[0]).toMatchObject({
      type: 'tool_call_completed',
      status,
      result: JSON.stringify(result),
    });
  });
});
