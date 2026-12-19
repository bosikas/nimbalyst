// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { registerSessionStoreFixture } from '../../../adapters/__tests__/sessionStoreFixture';
import { existsSync, promises as fs } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { tmpdir } from 'os';
import { OpenCodeSDKProtocol, OpenCodeServerManager, OpenCodeClientLike, OpenCodeSSEEvent } from '../OpenCodeSDKProtocol';
import { OpenCodeProvider } from '../../providers/OpenCodeProvider';
import { EventEmitter } from 'events';
import { createServer } from 'node:http';
import type { ChatAttachment } from '../../types';
import { partitionUnansweredQuestions } from '../../interactivePromptTools';
import { TranscriptRuntime } from '../../transcript/TranscriptRuntime';
import type { RawMessage } from '../../transcript/TranscriptTransformer';
import { createOpencodeClient } from '@opencode-ai/sdk/client';

// Mock child_process.spawn to avoid actually launching opencode
vi.mock('child_process', () => {
  const spawn = vi.fn(() => {
    const proc = new EventEmitter() as any;
    proc.kill = vi.fn(() => setImmediate(() => proc.emit('exit', null, 'SIGTERM')));
    proc.stdin = null;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 12345;
    return proc;
  });
  return { spawn, default: { spawn } };
});

// Mock net.createServer for port finding
vi.mock('net', () => {
  const createServer = vi.fn(() => {
    const server = new EventEmitter() as any;
    server.listen = vi.fn((_port: number, _host: string, cb: () => void) => {
      server.address = () => ({ port: 19999 });
      cb();
    });
    server.close = vi.fn((cb: () => void) => cb());
    return server;
  });
  return { createServer, default: { createServer } };
});

// Mock fetch for server health check
const mockFetch = vi.fn(async () => ({ ok: true }));
vi.stubGlobal('fetch', mockFetch);

function createAsyncEventStream(events: OpenCodeSSEEvent[]): AsyncIterable<OpenCodeSSEEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

function createMockSdkModule(
  sseEvents: OpenCodeSSEEvent[],
  commands: Array<{
    name: string;
    description?: string;
    agent?: string;
    model?: string;
    template: string;
    subtask?: boolean;
  }> = [],
) {
  const promptFn = vi.fn(async () => ({}));
  const createFn = vi.fn(async () => ({ data: { id: 'oc-session-1' } }));
  const listFn = vi.fn(async () => ({ data: [] }));
  const abortFn = vi.fn(async () => ({}));
  const summarizeFn = vi.fn(async () => ({ data: true }));
  const commandListFn = vi.fn(async () => ({ data: commands }));
  const subscribeFn = vi.fn(async () => ({
    stream: createAsyncEventStream(sseEvents),
  }));

  const mcpAddFn = vi.fn(async () => ({}));
  const permissionReplyFn = vi.fn(async (): Promise<{ data?: unknown; error?: unknown }> => ({ data: true }));

  const mockClient: OpenCodeClientLike = {
    session: {
      create: createFn,
      list: listFn,
      prompt: promptFn,
      abort: abortFn,
      summarize: summarizeFn,
    },
    command: {
      list: commandListFn,
    },
    global: {
      event: subscribeFn,
    },
    event: {
      subscribe: subscribeFn,
    },
    mcp: {
      add: mcpAddFn,
    },
    postSessionIdPermissionsPermissionId: permissionReplyFn,
  } as OpenCodeClientLike;

  const loadSdkModule = async () => ({
    createOpencodeClient: () => mockClient,
  });

  return {
    loadSdkModule,
    mockClient,
    promptFn,
    createFn,
    subscribeFn,
    summarizeFn,
    commandListFn,
    permissionReplyFn,
  };
}

registerSessionStoreFixture();

describe('OpenCodeSDKProtocol', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({ ok: true });
    OpenCodeProvider.resetCachedSdkSlashCommandsForTests();
  });

  it('shows the OpenCode prompt error without dumping the SDK response', async () => {
    const sdk = createMockSdkModule([]);
    sdk.promptFn.mockRejectedValueOnce({
      name: 'UnknownError', data: { message: 'Expected string aggregate field sessionID', body: 'private' },
    });
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const events = [];
    for await (const event of protocol.sendMessage(session, { content: 'test' })) events.push(event);
    expect(events).toContainEqual({ type: 'error', error: 'Expected string aggregate field sessionID' });
  });

  it('reports a truncated response even when Node describes it as aborted', async () => {
    const sdk = createMockSdkModule([]);
    sdk.promptFn.mockRejectedValueOnce(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const events = [];
    for await (const event of protocol.sendMessage(session, { content: 'test' })) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(events.some(event => event.type === 'complete')).toBe(false);
  });

  it('drains a finished reply within a single wait budget despite unrelated traffic', async () => {
    const sdk = createMockSdkModule([]);
    sdk.promptFn.mockResolvedValue({ data: { parts: [{ id: 'answer', type: 'text', text: 'Ready' }] } });
    let reads = 0;
    sdk.subscribeFn.mockResolvedValue({ stream: {
      async *[Symbol.asyncIterator]() {
        while (reads < 12) {
          reads++;
          await new Promise(resolve => setTimeout(resolve, 50));
          yield { type: 'session.status', properties: { sessionID: 'other' } };
        }
      },
    } });
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const events = [];
    for await (const event of protocol.sendMessage(session, { content: 'test' })) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'complete', content: 'Ready' }));
    expect(reads).toBeLessThan(12);
  });

  it('bounds worker transcript catch-up after a final reply even when saving each event is slow', async () => {
    const sdk = createMockSdkModule(Array.from({ length: 30 }, () => ({
      type: 'session.status', properties: { sessionID: 'oc-session-1', status: { type: 'busy' } },
    })));
    sdk.promptFn.mockResolvedValue({ data: {
      info: { role: 'assistant', id: 'final', tokens: { input: 100, output: 20 } },
      parts: [{ id: 'answer', type: 'text', text: 'Ready' }] } });
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({
      workspacePath: '/tmp/test', raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse', url: 'http://localhost/awm' } },
    });
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const events = [];
    try {
      for await (const event of protocol.sendMessage(session, { content: 'test' })) {
        if (event.type === 'raw_event') elapsed += 1_000;
        events.push(event);
      }
    } finally {
      clock.mockRestore();
      protocol.cleanupSession(session);
    }
    expect(elapsed).toBeLessThan(10_000);
    expect(events.filter(e => e.type === 'complete')).toEqual([expect.objectContaining({
      content: 'Ready', usage: expect.objectContaining({ input_tokens: 100, output_tokens: 20 }),
    })]);
  });

  it('cancels command discovery and lets the next turn refresh its catalog', async () => {
    const sdk = createMockSdkModule([], [{ name: 'review', template: 'Review' }]);
    const controller = new AbortController();
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const options = { workspacePath: '/tmp/test', raw: { abortSignal: controller.signal } };
    const session = await protocol.createSession(options);
    sdk.mockClient.command.list = vi.fn(sdk.mockClient.command.list).mockImplementationOnce(async options => {
      controller.abort();
      options?.signal?.throwIfAborted();
      return { data: [] };
    });
    await expect(protocol.listSlashCommands(session)).rejects.toMatchObject({ name: 'AbortError' });
    const next = await protocol.resumeSession(session.id, { workspacePath: options.workspacePath });
    await expect(protocol.listSlashCommands(next)).resolves.toEqual(['review']);
  });

  it.runIf(process.platform === 'linux' && existsSync('/usr/bin/setpriv'))(
    'ties the native server lifetime to the Linux host', async () => {
      const { spawn } = await import('child_process');
      const protocol = new OpenCodeSDKProtocol(createMockSdkModule([]).loadSdkModule);
      const session = await protocol.createSession({ workspacePath: '/tmp/test', raw: { skipDefaultInstructions: true } });
      try {
        const [file, args] = vi.mocked(spawn).mock.calls.at(-1)!;
        expect(file).toBe('/usr/bin/setpriv');
        expect(args.slice(0, 5)).toEqual(['--pdeathsig', 'KILL', '--', 'opencode', 'serve']);
      } finally {
        protocol.cleanupSession(session);
      }
    },
  );

  it('finishes from the synchronous reply when the event stream never sends idle', async () => {
    const sdk = createMockSdkModule([]);
    sdk.promptFn.mockResolvedValue({ data: {
      info: { role: 'assistant', sessionID: 'oc-session-1', id: 'm1' },
      parts: [{ id: 'answer', type: 'text', text: 'Recovered answer' }],
    } });
    const close = vi.fn();
    sdk.subscribeFn.mockResolvedValue({
      stream: { [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<OpenCodeSSEEvent>>(() => {}),
        return: close,
      }) },
    });
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const events = [];
    for await (const event of protocol.sendMessage(session, { content: 'test' })) events.push(event);
    expect(events.filter(event => event.type === 'complete')).toEqual([
      expect.objectContaining({ content: 'Recovered answer' }),
    ]);
    expect(close).toHaveBeenCalledOnce();
    expect(events).toContainEqual({ type: 'raw_event', metadata: { rawEvent: {
      type: 'message.part.delta', properties: { sessionID: 'oc-session-1', messageID: 'm1', partID: 'answer',
        field: 'text', delta: 'Recovered answer' },
    } } });
  }, 2500);

  it('recovers only the missing suffix and emits one completion for the modern idle status', async () => {
    const part = { id: 'answer', type: 'text', text: 'Partial' };
    const sdk = createMockSdkModule([
      { type: 'message.part.updated', properties: { part } },
      { type: 'session.status', properties: { sessionID: 'oc-session-1', status: { type: 'idle' } } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ]);
    sdk.promptFn.mockResolvedValue({ data: { parts: [{ ...part, text: 'Partial response' }] } });
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const events = [];
    for await (const event of protocol.sendMessage(session, { content: 'test' })) events.push(event);
    expect(events.filter(e => e.type === 'text').map(e => e.content)).toEqual(['Partial', ' response']);
    expect(events.filter(e => e.type === 'complete').map(e => e.content)).toEqual(['Partial response']);
  });

  it('uses a cancellable loopback transport for long prompts independent of the global fetch timeout', async () => {
    const sdk = createMockSdkModule([]);
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    for await (const _event of protocol.sendMessage(session, { content: 'test' })) { /* drain */ }
    const options = vi.mocked(sdk.mockClient.session.prompt).mock.calls[0][0];
    const send = options.fetch as (request: Request) => Promise<Response>;
    expect(send).toBeTypeOf('function');
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', data => { body += data; });
      req.on('end', () => {
        if (body === 'wait') return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ body, url: req.url, method: req.method }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Missing loopback server port');
      const url = 'http://127.0.0.1:' + address.port + '/session/abc/message?directory=project';
      const response = await send(new Request(url, { method: 'POST', body: 'test' }));
      expect(await response.json()).toEqual({ body: 'test', url: '/session/abc/message?directory=project', method: 'POST' });
      const controller = new AbortController();
      const pending = send(new Request(url, { method: 'POST', body: 'wait', signal: controller.signal }));
      await new Promise(resolve => server.once('request', resolve));
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('stops a successful worker and its tools before reporting completion', async () => {
    const { spawn } = await import('child_process');
    const sdk = createMockSdkModule([{ type: 'session.idle', properties: { sessionID: 'oc-session-1' } }]);
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const options = {
      workspacePath: '/tmp/test',
      raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse' as const, url: 'http://localhost/awm' } },
    };
    const session = await protocol.createSession(options);
    const server = vi.mocked(spawn).mock.results.at(-1)?.value;
    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      if (event.type === 'complete') {
        expect(server.kill).toHaveBeenCalledWith('SIGTERM');
        const resumed = await protocol.resumeSession(session.id, options);
        expect(vi.mocked(spawn).mock.results.at(-1)?.value).not.toBe(server);
        protocol.cleanupSession(resumed);
        return;
      }
    }
    throw new Error('Missing completion');
  });

  it('retires the failed worker server before AWM can hand the same checkout to a replacement', async () => {
    const { spawn } = await import('child_process');
    const sdk = createMockSdkModule([]);
    sdk.promptFn.mockRejectedValueOnce(new TypeError('fetch failed'));
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test',
      raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse', url: 'http://localhost/awm' } },
    });
    const server = vi.mocked(spawn).mock.results.at(-1)?.value;
    vi.mocked(server.kill).mockImplementation(() => true);
    const events: unknown[] = [];
    const drain = (async () => {
      for await (const event of protocol.sendMessage(session, { content: 'test' })) events.push(event);
    })();
    await vi.waitFor(() => expect(server.kill).toHaveBeenCalledWith('SIGTERM'));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    server.emit('exit', null, 'SIGTERM');
    await drain;
    expect(events).toContainEqual({ type: 'error', error: 'fetch failed' });
    protocol.cleanupSession(session);
    expect(server.kill).toHaveBeenCalledOnce();
  });

  it('emits a raw_event for every SSE event', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'unknown.custom', properties: { foo: 'bar' } },
      { type: 'message.part.updated', properties: { part: { type: 'text', text: 'hello', sessionID: 'oc-session-1', messageID: 'm1', id: 'p1' }, delta: 'hello' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const rawEvents = emitted.filter((e) => e.type === 'raw_event');
    expect(rawEvents).toHaveLength(sseEvents.length);
  });

  it('rejects a missing external directory for an AWM worker with a relative-path correction', async () => {
    const sdk = createMockSdkModule([{
      type: 'permission.asked',
      properties: { id: 'perm-bad', sessionID: 'oc-session-1', permission: 'external_directory',
        patterns: [join(tmpdir(), 'nonexistent-checkout-8357', 'scripts', '*')], metadata: {} },
    }]);
    const resolvePermission = vi.fn(async () => ({ decision: 'allow' as const, scope: 'once' as const }));
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule, { resolvePermission });
    const session = await protocol.createSession({ workspacePath: '/tmp/test',
      raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse', url: 'http://localhost/awm' } },
    });
    const wire = vi.fn(async (_request: Request) => Response.json(true));
    vi.stubGlobal('fetch', wire);
    try {
      for await (const _event of protocol.sendMessage(session, { content: 'test' })) { /* drain */ }
      expect(resolvePermission).not.toHaveBeenCalled();
      const request = wire.mock.calls[0][0];
      expect(new URL(request.url).pathname).toBe('/permission/perm-bad/reply');
      expect(await request.json()).toMatchObject({ reply: 'reject', message: expect.stringMatching(/relative/i) });
    } finally {
      vi.stubGlobal('fetch', mockFetch);
      protocol.cleanupSession(session);
    }
  });

  it('recovers a missed AWM permission only for this session and leaves existing directories alone', async () => {
    const sdk = createMockSdkModule([]);
    const protocol = new OpenCodeSDKProtocol(sdk.loadSdkModule);
    const session = await protocol.resumeSession('oc-session-1', { workspacePath: '/tmp/test',
      raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse', url: 'http://localhost/awm' } },
    });
    const missing = { sessionID: session.id, id: 'bad-path', permission: 'external_directory',
      patterns: [join(tmpdir(), 'nonexistent-checkout-8357', 'scripts', '*')] };
    const wire = vi.fn(async (request: Request) => request.method === 'GET' ? Response.json([
      { ...missing, sessionID: 'other', id: 'unrelated' },
      { ...missing, id: 'existing', patterns: [join(tmpdir(), '*')] },
      missing,
    ]) : Response.json(true));
    vi.stubGlobal('fetch', wire);
    try {
      for await (const _event of protocol.sendMessage(session, { content: 'resume' })) { /* drain */ }
      expect(wire.mock.calls.map(([r]) => new URL(r.url).pathname)).toEqual(['/permission', '/permission/bad-path/reply']);
      expect(sdk.promptFn).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal('fetch', mockFetch);
      protocol.cleanupSession(session);
    }
  });

  it.each([true, false])('only shows permission events when the host prompts (prompted=%s)', async (prompted) => {
    const sseEvents: OpenCodeSSEEvent[] = [
      {
        type: 'permission.asked',
        properties: {
          id: 'permission-1', sessionID: 'oc-session-1', permission: 'external_directory',
          patterns: ['/tmp/*'], always: ['/tmp/*'], metadata: { path: '/tmp/scratch.txt' },
        },
      },
      { type: 'permission.replied', properties: { sessionID: 'oc-session-1', requestID: 'permission-1', reply: 'once' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];
    const { loadSdkModule, permissionReplyFn } = createMockSdkModule(sseEvents);
    const answer = Promise.withResolvers<void>();
    const resolvePermission = vi.fn(async (_request: unknown, context: { onPrompt?: () => void }) => {
      if (prompted) {
        context.onPrompt?.();
        await answer.promise;
      }
      return { decision: 'allow' as const, scope: 'once' as const };
    });
    const protocol = new OpenCodeSDKProtocol(loadSdkModule, { resolvePermission });
    const session = await protocol.createSession({
      workspacePath: '/workspace',
      raw: { permissionsPath: '/project', abortSignal: new AbortController().signal },
    });
    const emitted: any[] = [];
    for await (const event of protocol.sendMessage(session, { content: 'test', sessionId: 'nim-session-1' })) {
      emitted.push(event);
      if ((event.metadata?.rawEvent as OpenCodeSSEEvent)?.type === 'permission.asked') answer.resolve();
    }

    const permissions = emitted.map(event => event.metadata?.rawEvent?.type)
      .filter(type => type?.startsWith('permission.'));
    expect(permissions).toEqual(prompted ? ['permission.asked', 'permission.replied'] : []);
    expect(resolvePermission).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'permission-1', sessionId: 'oc-session-1', permission: 'external_directory', patterns: ['/tmp/*'], always: ['/tmp/*'] }),
      expect.objectContaining({ sessionId: 'nim-session-1', workspacePath: '/workspace', permissionsPath: '/project' }),
    );
    expect(permissionReplyFn).toHaveBeenCalledWith({
      path: { id: 'oc-session-1', permissionID: 'permission-1' },
      query: { directory: '/workspace' },
      body: { response: 'once' },
    });
    expect(emitted.some((event) => event.type === 'complete')).toBe(true);
  });

  it.each([
    [{ decision: 'deny', scope: 'once' }, 'reject'],
    [{ decision: 'allow', scope: 'always' }, 'always'],
    [{ decision: 'allow', scope: 'session' }, 'once'],
  ] as const)('maps the host decision %j to native response %s', async (decision, response) => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'permission.updated', properties: { id: 'permission-1', sessionID: 'oc-session-1', type: 'bash', pattern: ['git status'], title: 'Run git status', metadata: {} } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];
    const { loadSdkModule, permissionReplyFn } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule, { resolvePermission: vi.fn(async () => decision) });
    const session = await protocol.createSession({ workspacePath: '/workspace' });
    for await (const _event of protocol.sendMessage(session, { content: 'test' })) { /* drain */ }
    expect(permissionReplyFn).toHaveBeenCalledWith(expect.objectContaining({ body: { response } }));
  });

  it('deduplicates repeated permission.updated frames by native permission ID', async () => {
    const permissionEvent: OpenCodeSSEEvent = {
      type: 'permission.updated',
      properties: { id: 'permission-1', sessionID: 'oc-session-1', permission: 'external_directory', patterns: ['/tmp/*'], always: ['/tmp/*'], metadata: {} },
    };
    const { loadSdkModule, permissionReplyFn } = createMockSdkModule([
      permissionEvent, permissionEvent, { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ]);
    const resolvePermission = vi.fn(async () => ({ decision: 'allow' as const, scope: 'once' as const }));
    const protocol = new OpenCodeSDKProtocol(loadSdkModule, { resolvePermission });
    const session = await protocol.createSession({ workspacePath: '/workspace' });
    for await (const _event of protocol.sendMessage(session, { content: 'test' })) { /* drain */ }
    expect(resolvePermission).toHaveBeenCalledTimes(1);
    expect(permissionReplyFn).toHaveBeenCalledTimes(1);
  });

  it('surfaces reply failures and aborts the native session instead of hanging', async () => {
    const { loadSdkModule, mockClient, permissionReplyFn } = createMockSdkModule([
      { type: 'permission.updated', properties: { id: 'permission-1', sessionID: 'oc-session-1', permission: 'external_directory', patterns: ['/tmp/*'], always: ['/tmp/*'], metadata: {} } },
    ]);
    permissionReplyFn.mockResolvedValueOnce({ error: 'connection lost' });
    const protocol = new OpenCodeSDKProtocol(loadSdkModule, { resolvePermission: async () => ({ decision: 'allow', scope: 'once' }) });
    const session = await protocol.createSession({ workspacePath: '/workspace' });
    const emitted: any[] = [];
    for await (const event of protocol.sendMessage(session, { content: 'test' })) emitted.push(event);
    expect(mockClient.session.abort).toHaveBeenCalledWith({ path: { id: 'oc-session-1' }, query: { directory: '/workspace' } });
    expect(emitted).toContainEqual(expect.objectContaining({ type: 'error', error: expect.stringContaining('OpenCode permission reply failed: connection lost') }));
    expect(emitted.some((event) => event.type === 'complete')).toBe(false);
  });

  it('keeps prompt echoes, reasoning and repeated snapshots out of the worker answer', async () => {
    const sessionID = 'oc-session-1';
    const part = (messageID: string, id: string, type: string, text: string) =>
      ({ type: 'message.part.updated', properties: { part: { sessionID, messageID, id, type, text } } });
    const delta = (partID: string, text: string) =>
      ({ type: 'message.part.delta', properties: { sessionID, messageID: 'a', partID, field: 'text', delta: text } });
    const { loadSdkModule } = createMockSdkModule([
      { type: 'message.updated', properties: { info: { sessionID, id: 'u', role: 'user' } } },
      part('u', 'prompt', 'text', 'report status'),
      part('a', 'r', 'reasoning', ''),
      delta('r', 'thinking'),
      part('a', 'r', 'reasoning', 'thinking'),
      part('a', 't', 'text', ''),
      delta('t', 'report'),
      part('a', 't', 'text', 'report sent'),
      part('a', 't', 'text', 'report sent'),
      { type: 'session.idle', properties: { sessionID } },
    ]);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted = [];
    for await (const event of protocol.sendMessage(session, { content: 'report status' })) emitted.push(event);
    expect(emitted.filter(e => e.type === 'text').map(e => e.content).join('')).toBe('report sent');
    expect(emitted.filter(e => e.type === 'reasoning').map(e => e.content)).toEqual(['thinking']);
    expect(emitted.at(-1)).toMatchObject({ type: 'complete', content: 'report sent' });
  });

  it('parses text part using delta', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'message.part.updated', properties: { part: { type: 'text', text: 'full', sessionID: 'oc-session-1', messageID: 'm1', id: 'p1' }, delta: 'hello opencode' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    expect(emitted.some((e) => e.type === 'text' && e.content === 'hello opencode')).toBe(true);
  });

  it('parses reasoning part', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'message.part.updated', properties: { part: { type: 'reasoning', text: 'thinking...', sessionID: 'oc-session-1', messageID: 'm1', id: 'p1' }, delta: 'thinking...' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    expect(emitted.some((e) => e.type === 'reasoning' && e.content === 'thinking...')).toBe(true);
  });

  it('parses tool part in running state as tool_call', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'tool', id: 'p1', sessionID: 'oc-session-1', messageID: 'm1',
            callID: 'call-1', tool: 'file_edit',
            state: { status: 'running', input: { path: '/foo.ts' } },
          },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const toolCall = emitted.find((e) => e.type === 'tool_call' && e.toolCall?.name === 'file_edit');
    expect(toolCall).toBeDefined();
    expect(toolCall.toolCall.id).toBe('call-1');
    expect(toolCall.toolCall.arguments).toEqual({ path: '/foo.ts' });
  });

  it('parses tool part in completed state as tool_result', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'tool', id: 'p1', sessionID: 'oc-session-1', messageID: 'm1',
            callID: 'call-1', tool: 'file_edit',
            state: { status: 'completed', output: 'File edited successfully' },
          },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const toolResult = emitted.find((e) => e.type === 'tool_result');
    expect(toolResult).toBeDefined();
    expect(toolResult.toolResult.name).toBe('file_edit');
    expect(toolResult.toolResult.result.success).toBe(true);
  });

  it('parses tool part in error state', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'tool', id: 'p1', sessionID: 'oc-session-1', messageID: 'm1',
            callID: 'call-1', tool: 'file_edit',
            state: { status: 'error', error: 'Permission denied' },
          },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const toolResult = emitted.find((e) => e.type === 'tool_result');
    expect(toolResult).toBeDefined();
    expect(toolResult.toolResult.result.success).toBe(false);
    expect(toolResult.toolResult.result.error).toBe('Permission denied');
  });

  it('parses file.edited with file property', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'file.edited', properties: { file: '/bar.ts' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const fileEdit = emitted.find((e) => e.type === 'tool_call' && e.metadata?.isFileEditNotification);
    expect(fileEdit).toBeDefined();
    expect(fileEdit.toolCall.arguments).toEqual({ file_path: '/bar.ts' });
  });

  it('parses session.idle as complete event', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'message.part.updated', properties: { part: { type: 'text', text: 'done', sessionID: 'oc-session-1', messageID: 'm1', id: 'p1' }, delta: 'done' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const completeEvent = emitted.find((e) => e.type === 'complete');
    expect(completeEvent).toBeDefined();
    const eventsAfterComplete = emitted.slice(emitted.indexOf(completeEvent) + 1);
    expect(eventsAfterComplete).toHaveLength(0);
  });

  it('normalizes assistant usage and keeps the latest message as current context', async () => {
    const assistantUsage = (
      id: string,
      modelID: string,
      input: number,
      output: number,
      cacheRead: number,
      cacheWrite: number,
    ): OpenCodeSSEEvent => ({
      type: 'message.updated',
      properties: {
        info: {
          id,
          sessionID: 'oc-session-1',
          role: 'assistant',
          providerID: 'anthropic',
          modelID,
          tokens: {
            input,
            output,
            reasoning: 0,
            cache: { read: cacheRead, write: cacheWrite },
          },
        },
      },
    });
    const sseEvents = [
      assistantUsage('message-1', 'claude-sonnet-4', 100, 20, 1_000, 50),
      // The same message can be updated with final counts; it must replace,
      // not double-count, the earlier snapshot.
      assistantUsage('message-1', 'claude-sonnet-4', 120, 25, 1_100, 55),
      assistantUsage('message-2', 'claude-sonnet-4', 200, 30, 2_000, 75),
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    expect(emitted.find((event) => event.type === 'complete')).toMatchObject({
      usage: {
        input_tokens: 320,
        output_tokens: 55,
        total_tokens: 375,
        cache_read_input_tokens: 3_100,
        cache_creation_input_tokens: 130,
      },
      contextFillTokens: 2_275,
      metadata: {
        openCodeModelId: 'opencode:anthropic/claude-sonnet-4',
      },
    });
  });

  it('parses session.error with error object', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.error', properties: { sessionID: 'oc-session-1', error: { type: 'api', message: 'rate limited' } } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    expect(emitted.some((e) => e.type === 'error' && e.error === 'rate limited')).toBe(true);
  });

  it('filters events by session ID', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'permission.updated', properties: { id: 'other-permission', sessionID: 'other-session', permission: 'external_directory', patterns: ['/tmp/*'], always: ['/tmp/*'], metadata: {} } },
      { type: 'message.part.updated', properties: { part: { type: 'text', text: 'other', sessionID: 'other-session', messageID: 'm1', id: 'p1' }, delta: 'other' } },
      { type: 'message.part.updated', properties: { part: { type: 'text', text: 'mine', sessionID: 'oc-session-1', messageID: 'm2', id: 'p2' }, delta: 'mine' } },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'test' })) {
      emitted.push(event);
    }

    const textEvents = emitted.filter((e) => e.type === 'text');
    expect(textEvents).toHaveLength(1);
    expect(textEvents[0].content).toBe('mine');
    expect(emitted.some((event) => event.metadata?.rawEvent?.properties?.id === 'other-permission')).toBe(false);
  });

  it.each([
    ['Review changes', 'Review changes'],
    [undefined, 'Nimbalyst'],
  ])('creates sessions with a non-default title to skip automatic title inference (%s)', async (sessionTitle, title) => {
    const { loadSdkModule, createFn } = createMockSdkModule([]);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test', raw: { sessionTitle } });

    expect(session.id).toBe('oc-session-1');
    expect(session.platform).toBe('opencode-sdk');
    expect(createFn).toHaveBeenCalledTimes(1);
    expect(createFn).toHaveBeenCalledWith(expect.objectContaining({ body: { title } }));
  });

  it('keeps declared slash-command support aligned with command.list and its cross-instance cache', async () => {
    const workspacePath = tmpdir();
    const commands = [
      { name: 'review', description: 'Review changes', template: 'Review the current changes' },
      { name: 'handoff', template: 'Prepare a handoff', subtask: true },
    ];
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];
    const { loadSdkModule, commandListFn } = createMockSdkModule(sseEvents, commands);
    const provider = new OpenCodeProvider({ protocol: new OpenCodeSDKProtocol(loadSdkModule) });

    for await (const _chunk of provider.sendMessage(
      'load workflows',
      undefined,
      'nimbalyst-session-commands',
      undefined,
      workspacePath,
    )) {
      // drain
    }

    // A second turn must not re-fetch: the catalog belongs to the server
    // process, so it is fetched once per server rather than once per message.
    for await (const _chunk of provider.sendMessage(
      'second turn',
      undefined,
      'nimbalyst-session-commands',
      undefined,
      workspacePath,
    )) {
      // drain
    }

    expect(provider.getAgentCapabilities().slashCommands).toBe(true);
    expect(provider.getSlashCommands()).toEqual(['review', 'handoff']);
    expect(OpenCodeProvider.getCachedSdkSlashCommands(workspacePath)).toEqual(['review', 'handoff']);
    expect(OpenCodeProvider.getCachedSdkSlashCommands('/another/project')).toEqual([]);
    expect(new OpenCodeProvider().getSlashCommands()).toEqual([]);
    expect(commandListFn).toHaveBeenCalledTimes(1);
    expect(commandListFn).toHaveBeenCalledWith({ query: { directory: workspacePath }, signal: expect.any(AbortSignal) });
  });

  it('compacts a default-model session with its observed assistant model', async () => {
    const workspacePath = tmpdir();
    const sseEvents: OpenCodeSSEEvent[] = [
      {
        type: 'message.updated',
        properties: {
          info: {
            id: 'message-compact',
            sessionID: 'oc-session-1',
            role: 'assistant',
            providerID: 'anthropic',
            modelID: 'claude-sonnet-4-5',
            tokens: {
              input: 100,
              output: 20,
              reasoning: 0,
              cache: { read: 500, write: 10 },
            },
          },
        },
      },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];
    const { loadSdkModule, summarizeFn } = createMockSdkModule(sseEvents);
    const provider = new OpenCodeProvider({ protocol: new OpenCodeSDKProtocol(loadSdkModule) });
    await provider.initialize({ model: 'default' });

    expect(provider.getAgentCapabilities().compaction).toBe('rpc');
    // Nothing has ever been sent for this session, so there is no OpenCode
    // conversation to compact -- the only case the RPC legitimately refuses.
    await expect(provider.compactSession('cold-session')).rejects.toThrow(/no OpenCode conversation/i);

    for await (const _chunk of provider.sendMessage(
      'start session',
      undefined,
      'nimbalyst-session-compact',
      undefined,
      workspacePath,
    )) {
      // drain
    }
    await provider.compactSession('nimbalyst-session-compact');

    expect(summarizeFn).toHaveBeenCalledWith({
      path: { id: 'oc-session-1' },
      query: { directory: workspacePath },
      body: { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' },
    });
  });

  it('compacts a session restored from storage that has sent nothing through this instance', async () => {
    // The Compact button is offered for every OpenCode session, so a session
    // restored after a restart has to compact through a resume rather than
    // failing on "no live session".
    const workspacePath = tmpdir();
    const { loadSdkModule, summarizeFn } = createMockSdkModule([]);
    const provider = new OpenCodeProvider({ protocol: new OpenCodeSDKProtocol(loadSdkModule) });
    await provider.initialize({ model: 'opencode:openai/gpt-5' });

    await provider.compactSession('nimbalyst-session-restored', {
      workspacePath,
      providerSessionId: 'oc-session-restored',
    });

    expect(summarizeFn).toHaveBeenCalledWith({
      path: { id: 'oc-session-restored' },
      query: { directory: workspacePath },
      body: { providerID: 'openai', modelID: 'gpt-5' },
    });
  });

  it('balances the server reference when session creation fails before a retry', async () => {
    OpenCodeServerManager.resetForTests();
    const { loadSdkModule, createFn } = createMockSdkModule([]);
    createFn.mockRejectedValueOnce(new Error('transient session.create failure'));
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);

    await expect(protocol.createSession({ workspacePath: '/tmp/test' })).rejects.toThrow(
      'transient session.create failure',
    );

    const session = await protocol.createSession({ workspacePath: '/tmp/test' });
    protocol.cleanupSession(session);

    expect(OpenCodeServerManager.getInstance().isRunning).toBe(false);
  });

  it('stops a worker before prompting when OpenCode reports a disconnected AWM server', async () => {
    const { loadSdkModule, mockClient, createFn } = createMockSdkModule([]);
    vi.mocked(mockClient.mcp.add).mockResolvedValue({
      data: { 'nimbalyst-awm': { status: 'failed' } },
    });
    const worker = new OpenCodeSDKProtocol(loadSdkModule);
    await expect(worker.createSession({
      workspacePath: '/tmp/test',
      raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse', url: 'http://localhost/awm' } },
    })).rejects.toThrow('worker report server');
    expect(createFn).not.toHaveBeenCalled();
  });

  it('starts a separate server for sessions that replace project instructions', async () => {
    OpenCodeServerManager.resetForTests();
    const { spawn } = await import('child_process');
    const launches = vi.mocked(spawn);
    const { loadSdkModule } = createMockSdkModule([]);
    const ordinary = new OpenCodeSDKProtocol(loadSdkModule);
    const custom = new OpenCodeSDKProtocol(loadSdkModule);
    const count = launches.mock.calls.length;
    const regular = await ordinary.createSession({ workspacePath: '/tmp/test' });
    const replacement = await custom.createSession({ workspacePath: '/tmp/test', raw: { skipDefaultInstructions: true } });
    try {
      expect(launches.mock.calls).toHaveLength(count + 2);
      expect(OpenCodeServerManager.getInstance()).not.toBe(OpenCodeServerManager.getInstance(true));
      expect(launches.mock.calls[count + 1][2]).toMatchObject({
        env: { OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true' },
      });
    } finally {
      custom.cleanupSession(replacement);
      ordinary.cleanupSession(regular);
    }
  });

  it('isolates ordinary MCP sessions in the same directory without disabling project configuration', async () => {
    OpenCodeServerManager.resetForTests();
    const { spawn } = await import('child_process');
    const launches = vi.mocked(spawn).mock.calls;
    const count = launches.length;
    const { loadSdkModule } = createMockSdkModule([]);
    const first = new OpenCodeSDKProtocol(loadSdkModule);
    const second = new OpenCodeSDKProtocol(loadSdkModule);
    const options = { workspacePath: '/tmp/test', mcpServers: {
      'nimbalyst-host': { type: 'sse', url: 'http://localhost/one' },
    } };
    try {
      const session = await first.createSession(options);
      await second.createSession({ ...options, mcpServers: {
        'nimbalyst-host': { type: 'sse', url: 'http://localhost/two' },
      } });
      await first.resumeSession(session.id, options);
      expect(launches).toHaveLength(count + 2);
      for (const launch of launches.slice(count)) {
        expect((launch[2] as {env: Record<string, string>}).env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
      }
    } finally {
      OpenCodeServerManager.resetForTests();
    }
  });

  it('keeps project guards and isolates worker MCP bindings when replacing instructions', async () => {
    OpenCodeServerManager.resetForTests();
    const root = await fs.mkdtemp(join(tmpdir(), 'open code-'));
    const plugin = join(root, '.opencode/plugins/guard.js');
    await fs.mkdir(join(root, '.opencode/plugins'), { recursive: true });
    // AI-Setup links the shared plugin into each Linux worktree.
    const shared = join(root, 'shared.js');
    await fs.writeFile(shared, 'export const Guard = async () => ({})');
    if (process.platform === 'win32') await fs.copyFile(shared, plugin);
    else await fs.symlink(shared, plugin);
    const { spawn } = await import('child_process');
    const launches = vi.mocked(spawn).mock.calls;
    const count = launches.length;
    const { loadSdkModule } = createMockSdkModule([]);
    const workers = [new OpenCodeSDKProtocol(loadSdkModule), new OpenCodeSDKProtocol(loadSdkModule)];
    const options = { workspacePath: root, raw: { skipDefaultInstructions: true },
      mcpServers: { 'nimbalyst-awm': { type: 'sse', url: 'http://localhost/awm' } },
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ autoupdate: false }) } };
    try {
      const first = await workers[0].createSession(options);
      await workers[0].resumeSession(first.id, options);
      await workers[1].createSession(options);
      expect(launches).toHaveLength(count + 2);
      for (const launch of launches.slice(count)) {
        const env = (launch[2] as {env: Record<string, string>}).env;
        expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('true');
        expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({
          autoupdate: false, plugin: [pathToFileURL(plugin).href],
        });
      }
    } finally {
      OpenCodeServerManager.resetForTests();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('releases the OpenCode server reference when the provider is destroyed', async () => {
    // Nothing calls the provider's own cleanup hooks; destroy() is what
    // ProviderFactory reaches, so it has to be the point where live protocol
    // sessions -- and the server they hold open -- are handed back.
    OpenCodeServerManager.resetForTests();
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];
    const { loadSdkModule } = createMockSdkModule(sseEvents);
    const provider = new OpenCodeProvider({ protocol: new OpenCodeSDKProtocol(loadSdkModule) });

    for (const turn of ['first', 'second']) {
      for await (const _chunk of provider.sendMessage(
        turn,
        undefined,
        'nimbalyst-session-destroy',
        undefined,
        tmpdir(),
      )) {
        // drain
      }
    }
    expect(OpenCodeServerManager.getInstance().isRunning).toBe(true);

    provider.destroy();

    expect(OpenCodeServerManager.getInstance().isRunning).toBe(false);
  });

  it('resumes session with existing ID', async () => {
    const { loadSdkModule } = createMockSdkModule([]);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.resumeSession('existing-session', { workspacePath: '/tmp/test' });

    expect(session.id).toBe('existing-session');
    expect(session.platform).toBe('opencode-sdk');
    expect(session.raw?.resume).toBe(true);
  });

  it('forkSession falls back to createSession', async () => {
    const { loadSdkModule, createFn } = createMockSdkModule([]);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.forkSession('old-session', { workspacePath: '/tmp/test' });

    expect(session.id).toBe('oc-session-1');
    expect(createFn).toHaveBeenCalledTimes(1);
  });

  it('sends prompt with text parts', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule, promptFn } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });

    for await (const _event of protocol.sendMessage(session, { content: 'hello world' })) {
      // drain
    }

    expect(promptFn).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { id: 'oc-session-1' },
        body: {
          parts: [{ type: 'text', text: 'hello world' }],
        },
      })
    );
  });

  it('serializes the system addendum, model and variant through the actual SDK on resume', async () => {
    const { loadSdkModule } = createMockSdkModule([
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ]);
    const wireFetch = vi.fn(async (_request: Request) => Response.json({}));
    const protocol = new OpenCodeSDKProtocol(async () => {
      const { createOpencodeClient: createMockClient } = await loadSdkModule();
      return {
        createOpencodeClient: ({ baseUrl }) => {
          const mockClient = createMockClient();
          const sdk = createOpencodeClient({ baseUrl });
          mockClient.session.prompt = (options) =>
            sdk.session.prompt({ ...(options as Parameters<typeof sdk.session.prompt>[0]), fetch: wireFetch });
          return mockClient;
        },
      };
    });
    const session = await protocol.resumeSession('oc-session-1', {
      workspacePath: '/tmp/test',
      model: 'opencode:anthropic/claude-sonnet-4-6',
      raw: { systemPrompt: 'Follow the session directive.', openCodeVariant: 'high' },
    });

    for await (const _event of protocol.sendMessage(session, { content: 'hello world' })) {
      // drain
    }

    const [[request]] = wireFetch.mock.calls;
    expect(new URL(request.url).pathname).toBe('/session/oc-session-1/message');
    expect(new URL(request.url).searchParams.get('directory')).toBe('/tmp/test');
    await expect(request.json()).resolves.toEqual({
      model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
      system: 'Follow the session directive.',
      variant: 'high',
      parts: [{ type: 'text', text: 'hello world' }],
    });
  });

  it('serializes session tool rules as the prompt tools field', async () => {
    const { loadSdkModule } = createMockSdkModule([
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ]);
    const wireFetch = vi.fn(async (_request: Request) => Response.json({}));
    const protocol = new OpenCodeSDKProtocol(async () => {
      const { createOpencodeClient: createMockClient } = await loadSdkModule();
      return {
        createOpencodeClient: ({ baseUrl }) => {
          const mockClient = createMockClient();
          const sdk = createOpencodeClient({ baseUrl });
          mockClient.session.prompt = (options) =>
            sdk.session.prompt({ ...(options as Parameters<typeof sdk.session.prompt>[0]), fetch: wireFetch });
          return mockClient;
        },
      };
    });
    const session = await protocol.resumeSession('oc-session-1', {
      workspacePath: '/tmp/test',
      model: 'opencode:anthropic/claude-sonnet-4-6',
      raw: { openCodeToolRules: { 'extra_*': false, edit: false, bash: false } },
    });

    for await (const _event of protocol.sendMessage(session, { content: 'hello world' })) {
      // drain
    }

    const [[request]] = wireFetch.mock.calls;
    const body = await request.json();
    expect(body.tools).toEqual({ 'extra_*': false, edit: false, bash: false });
  });

  it.each(['reply', 'reject', 'interrupt'] as const)(
    'routes native question %s through the correct workspace and persists a terminal tool result',
    async (action) => {
      const request = {
        id: 'que-native-1',
        sessionID: 'oc-session-1',
        questions: [{
          question: 'Which actions?',
          header: 'Actions',
          multiple: true,
          options: [{ label: 'Build, then test', description: 'Run both tasks' }],
        }],
      };
      const { loadSdkModule, mockClient, subscribeFn } = createMockSdkModule([
        { type: 'question.asked', properties: { ...request, sessionID: 'other-session' } },
        { type: 'question.asked', properties: request },
        { type: 'question.asked', properties: request },
        { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
      ]);
      const protocol = new OpenCodeSDKProtocol(loadSdkModule);
      const controller = new AbortController();
      const selections = ['Build, then test', 'inspect logs, too'];
      const answers = { 'Which actions?': JSON.stringify(selections) };
      const replaySessionId = 'nimbalyst-replay-session';
      const rows: RawMessage[] = [];
      const readOpenQuestions = async () => {
        // The browser reconstructs its pending cards from transcript history
        // on reconnect, with no access to the protocol's live question map.
        const replay = new TranscriptRuntime({
          getMessages: async (id, afterId = 0) => rows.filter((row) => row.sessionId === id && row.id > afterId),
        });
        return partitionUnansweredQuestions(await replay.getViewMessages(replaySessionId, 'opencode')).open;
      };
      let questionsOnReconnect: Awaited<ReturnType<typeof readOpenQuestions>> | undefined;
      const ask = vi.fn(async () => {
        questionsOnReconnect = await readOpenQuestions();
        if (action === 'interrupt') {
          protocol.abortSession(session);
          controller.abort();
        }
        return action === 'reply'
          ? { answers, respondedBy: 'desktop' }
          : action === 'reject' ? { respondedBy: 'desktop' } : {};
      });
      const settle = vi.fn();
      const session = await protocol.resumeSession('oc-session-1', {
        workspacePath: '/tmp/test',
        raw: { abortSignal: controller.signal, openCodeQuestionHost: { ask, settle } },
      });
      const wireFetch = vi.fn(async (_request: Request) => Response.json(true));
      vi.stubGlobal('fetch', wireFetch);
      try {
        const events = [];
        for await (const event of protocol.sendMessage(session, { content: 'Ask for an action' })) {
          events.push(event);
          if (event.type === 'raw_event') {
            rows.push({
              id: rows.length + 1,
              sessionId: replaySessionId,
              source: 'opencode',
              direction: 'output',
              content: JSON.stringify(event.metadata?.rawEvent),
              createdAt: new Date(),
              hidden: true,
            });
          }
        }
        expect(ask).toHaveBeenCalledExactlyOnceWith(request, controller.signal);
        expect(settle).toHaveBeenCalledExactlyOnceWith(request.id, action === 'reply'
          ? { answers, respondedBy: 'desktop' }
          : action === 'reject' ? { respondedBy: 'desktop' } : {});
        expect(questionsOnReconnect).toEqual([expect.objectContaining({
          id: request.id,
          toolName: 'AskUserQuestion',
        })]);
        await expect(readOpenQuestions()).resolves.toEqual([]);
        expect(events.map((event) => event.metadata?.rawEvent)).toContainEqual(expect.objectContaining({
          type: 'message.part.updated',
          properties: { part: expect.objectContaining({
            callID: request.id,
            tool: 'AskUserQuestion',
            state: expect.objectContaining({
              status: 'completed',
              output: JSON.stringify({ answers: action === 'reply' ? answers : {}, cancelled: action !== 'reply' }),
            }),
          }) },
        }));
        if (action === 'interrupt') {
          expect(mockClient.session.abort).toHaveBeenCalledWith({
            path: { id: 'oc-session-1' },
            query: { directory: '/tmp/test' },
          });
          subscribeFn.mockResolvedValueOnce({ stream: createAsyncEventStream([
            { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
          ]) });
          const resumed = await protocol.resumeSession(session.id, { workspacePath: '/tmp/test' });
          const resumedEvents = [];
          for await (const event of protocol.sendMessage(resumed, { content: 'Continue' })) {
            resumedEvents.push(event);
          }
          expect(resumedEvents.at(-1)?.type).toBe('complete');
        }
        const [[wireRequest]] = wireFetch.mock.calls;
        expect(wireRequest.method).toBe('POST');
        const url = new URL(wireRequest.url);
        expect(url.pathname).toBe(`/question/${request.id}/${action === 'reply' ? 'reply' : 'reject'}`);
        expect(url.searchParams.get('directory')).toBe('/tmp/test');
        if (action === 'reply') {
          await expect(wireRequest.json()).resolves.toEqual({ answers: [selections] });
        } else {
          expect(wireRequest.body).toBeNull();
        }
      } finally {
        vi.stubGlobal('fetch', mockFetch);
      }
    },
  );

  it('routes the shared question actions to the matching OpenCode provider session', async () => {
    const request = {
      id: 'que-native-provider',
      sessionID: 'oc-session-1',
      questions: [{
        question: 'Which color?',
        header: 'Color',
        options: [{ label: 'Blue', description: 'Select blue' }],
      }],
    };
    const { loadSdkModule } = createMockSdkModule([
      { type: 'question.asked', properties: request },
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ]);
    const provider = new OpenCodeProvider({ protocol: new OpenCodeSDKProtocol(loadSdkModule) });
    const sessionId = 'nimbalyst-session-native-question';
    const answers = { 'Which color?': JSON.stringify(['Blue']) };
    const decisions: boolean[] = [];
    const answered = vi.fn();
    provider.on('askUserQuestion:pending', ({ questionId }) => {
      decisions.push(provider.resolveAskUserQuestion(questionId, answers, 'unrelated-session'));
      decisions.push(provider.resolveAskUserQuestion(questionId, answers, sessionId));
      decisions.push(provider.resolveAskUserQuestion(questionId, answers, sessionId));
    });
    provider.on('askUserQuestion:answered', answered);
    vi.stubGlobal('fetch', async () => Response.json(true));
    try {
      for await (const _chunk of provider.sendMessage('Ask for a color', undefined, sessionId, undefined, tmpdir())) {
        // drain
      }
      expect(decisions).toEqual([false, true, false]);
      expect(answered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        questionId: request.id,
        sessionId,
        answers,
        cancelled: false,
      }));
    } finally {
      provider.destroy();
      vi.stubGlobal('fetch', mockFetch);
    }
  });

  it('sends the session role on the prompt body, never on session creation', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule, promptFn, createFn } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({
      workspacePath: '/tmp/test',
      model: 'opencode:anthropic/claude-sonnet-4-5',
      raw: { openCodeAgent: 'plan' },
    });

    for await (const _event of protocol.sendMessage(session, { content: 'review this' })) {
      // drain
    }

    // `POST /session` accepts only parentID/title -- an agent passed there is
    // silently dropped, which is why PR #624 never activated the role.
    const createBody = (createFn.mock.calls[0] as unknown as Array<{ body?: Record<string, unknown> }>)[0]?.body;
    expect(createBody ?? {}).not.toHaveProperty('agent');

    const promptBody = (promptFn.mock.calls[0] as unknown as Array<{ body: Record<string, unknown> }>)[0].body;
    expect(promptBody.agent).toBe('plan');
    // Model precedence: OpenCode resolves input.model ?? agent.model ?? session
    // model, and Nimbalyst keeps sending its own model so the picker still
    // describes what runs (#730). The role does not displace it.
    expect(promptBody.model).toEqual({ providerID: 'anthropic', modelID: 'claude-sonnet-4-5' });
  });

  it('omits the role when the session has none, leaving OpenCode its default agent', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule, promptFn } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({
      workspacePath: '/tmp/test',
      raw: { openCodeAgent: '   ' },
    });

    for await (const _event of protocol.sendMessage(session, { content: 'hello' })) {
      // drain
    }

    const promptBody = (promptFn.mock.calls[0] as unknown as Array<{ body: Record<string, unknown> }>)[0].body;
    expect(promptBody).not.toHaveProperty('agent');
  });

  it('rejects an unparseable configured model instead of prompting with the OpenCode default', async () => {
    const invalidModel = 'opencode:claude-sonnet-4-5';
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const { loadSdkModule, promptFn } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test', model: invalidModel });
    const emitted: any[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'use my selected model' })) {
      emitted.push(event);
    }

    expect(promptFn).not.toHaveBeenCalled();
    expect(emitted).toContainEqual(expect.objectContaining({ type: 'error', error: expect.stringContaining(invalidModel) }));
  });

  it('inlines a pasted-text document attachment as a second text part', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const tmpFile = join(tmpdir(), `nimbalyst-opencode-paste-${Date.now()}.txt`);
    await fs.writeFile(tmpFile, 'pasted body content', 'utf-8');

    const attachment: ChatAttachment = {
      id: 'att-1',
      filename: 'pasted-text-2026-05-01.txt',
      filepath: tmpFile,
      mimeType: 'text/plain',
      size: 19,
      type: 'document',
      addedAt: Date.now(),
    };

    try {
      const { loadSdkModule, promptFn } = createMockSdkModule(sseEvents);
      const protocol = new OpenCodeSDKProtocol(loadSdkModule);
      const session = await protocol.createSession({ workspacePath: '/tmp/test' });

      for await (const _event of protocol.sendMessage(session, {
        content: 'look at @pasted-text-2026-05-01.txt',
        attachments: [attachment],
      })) {
        // drain
      }

      const callBody = ((promptFn.mock.calls[0] as unknown as Array<{ body: { parts: Array<{ type: string; text?: string }> } }>)[0]).body;
      expect(callBody.parts).toHaveLength(2);
      expect(callBody.parts[0]).toEqual({ type: 'text', text: 'look at @pasted-text-2026-05-01.txt' });
      expect(callBody.parts[1].type).toBe('text');
      expect(callBody.parts[1].text).toContain('<file name="pasted-text-2026-05-01.txt">');
      expect(callBody.parts[1].text).toContain('pasted body content');
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });

  it('inlines an image attachment as a base64 data: file part', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const tmpFile = join(tmpdir(), `nimbalyst-opencode-paste-${Date.now()}.png`);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fs.writeFile(tmpFile, pngBytes);

    const attachment: ChatAttachment = {
      id: 'att-img-1',
      filename: 'pasted-image.png',
      filepath: tmpFile,
      mimeType: 'image/png',
      size: pngBytes.length,
      type: 'image',
      addedAt: Date.now(),
    };

    try {
      const { loadSdkModule, promptFn } = createMockSdkModule(sseEvents);
      const protocol = new OpenCodeSDKProtocol(loadSdkModule);
      const session = await protocol.createSession({ workspacePath: '/tmp/test' });

      for await (const _event of protocol.sendMessage(session, {
        content: 'see @pasted-image.png',
        attachments: [attachment],
      })) {
        // drain
      }

      const callBody = ((promptFn.mock.calls[0] as unknown as Array<{ body: { parts: Array<Record<string, unknown>> } }>)[0]).body;
      expect(callBody.parts).toHaveLength(2);
      expect(callBody.parts[1]).toEqual({
        type: 'file',
        mime: 'image/png',
        filename: 'pasted-image.png',
        url: `data:image/png;base64,${pngBytes.toString('base64')}`,
      });
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  });

  describe('server startup recovery', () => {
    beforeEach(() => {
      OpenCodeServerManager.resetForTests();
      // Keep the health-check deadline tiny so the timeout path is fast in tests.
      OpenCodeServerManager.startupTimeoutOverrideMs = 250;
    });

    afterEach(() => {
      OpenCodeServerManager.resetForTests();
      OpenCodeServerManager.startupTimeoutOverrideMs = null;
      mockFetch.mockResolvedValue({ ok: true });
    });

    it('retries after a startup timeout instead of caching the rejection for the whole session', async () => {
      // First attempt: server never passes its health check -> startup throws.
      mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));
      const { loadSdkModule } = createMockSdkModule([]);
      const protocol = new OpenCodeSDKProtocol(loadSdkModule);

      await expect(protocol.createSession({ workspacePath: '/tmp/test' })).rejects.toThrow();

      // Server is healthy now; a new message must re-spawn and succeed rather than
      // instantly re-failing on the cached rejected readyPromise.
      mockFetch.mockResolvedValue({ ok: true });
      const session = await protocol.createSession({ workspacePath: '/tmp/test' });
      expect(session.id).toBe('oc-session-1');
    });

    it('adopts a server that only becomes healthy at the deadline instead of orphaning it', async () => {
      // Force an immediate timeout so the health poll never succeeds, then let
      // the last-chance probe find the server healthy.
      OpenCodeServerManager.startupTimeoutOverrideMs = 0;
      mockFetch.mockResolvedValue({ ok: true });

      const { loadSdkModule } = createMockSdkModule([]);
      const protocol = new OpenCodeSDKProtocol(loadSdkModule);

      const session = await protocol.createSession({ workspacePath: '/tmp/test' });
      expect(session.id).toBe('oc-session-1');
      // Adopted, not killed-and-respawned: the original process is still running.
      expect(OpenCodeServerManager.getInstance().isRunning).toBe(true);
    });

    it('abandons a hung health probe and adopts the server on a later tick instead of at the deadline (#1428)', async () => {
      vi.useFakeTimers();
      try {
        // Deadline far away: if the hung probe is not abandoned, adoption only
        // happens via the late-ready fallback at this deadline.
        OpenCodeServerManager.startupTimeoutOverrideMs = 60_000;

        // First probe: an ESTABLISHED connection that never answers. It only
        // settles when the caller aborts it via the request signal.
        let hungProbeAborted = false;
        mockFetch.mockImplementationOnce(((_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              hungProbeAborted = true;
              reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'));
            });
          })) as any);

        const { loadSdkModule } = createMockSdkModule([]);
        const protocol = new OpenCodeSDKProtocol(loadSdkModule);

        let settled = false;
        const sessionPromise = protocol.createSession({ workspacePath: '/tmp/test' }).finally(() => {
          settled = true;
        });

        // A few seconds covers the per-probe budget plus several poll ticks,
        // and is nowhere near the 60s startup deadline.
        await vi.advanceTimersByTimeAsync(5_000);

        expect(hungProbeAborted).toBe(true);
        expect(settled).toBe(true);
        const session = await sessionPromise;
        expect(session.id).toBe('oc-session-1');
        expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(OpenCodeServerManager.getInstance().isRunning).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('surfaces a missing-CLI spawn error instead of a generic timeout', async () => {
      const childProcess = await import('child_process');
      (childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
        const proc = new EventEmitter() as any;
        proc.kill = vi.fn();
        proc.stdin = null;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.pid = undefined;
        queueMicrotask(() => {
          const err: NodeJS.ErrnoException = new Error('spawn opencode ENOENT');
          err.code = 'ENOENT';
          proc.emit('error', err);
        });
        return proc;
      });
      mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));

      const { loadSdkModule } = createMockSdkModule([]);
      const protocol = new OpenCodeSDKProtocol(loadSdkModule);

      await expect(protocol.createSession({ workspacePath: '/tmp/test' })).rejects.toThrow(/not found|ENOENT/i);
    });
  });

  it('falls back to an inline error note when an attachment cannot be read', async () => {
    const sseEvents: OpenCodeSSEEvent[] = [
      { type: 'session.idle', properties: { sessionID: 'oc-session-1' } },
    ];

    const attachment: ChatAttachment = {
      id: 'att-missing',
      filename: 'missing.txt',
      filepath: join(tmpdir(), `nimbalyst-opencode-missing-${Date.now()}.txt`),
      mimeType: 'text/plain',
      size: 0,
      type: 'document',
      addedAt: Date.now(),
    };

    const { loadSdkModule, promptFn } = createMockSdkModule(sseEvents);
    const protocol = new OpenCodeSDKProtocol(loadSdkModule);
    const session = await protocol.createSession({ workspacePath: '/tmp/test' });

    for await (const _event of protocol.sendMessage(session, {
      content: 'see @missing.txt',
      attachments: [attachment],
    })) {
      // drain
    }

    const callBody = ((promptFn.mock.calls[0] as unknown as Array<{ body: { parts: Array<{ type: string; text?: string }> } }>)[0]).body;
    expect(callBody.parts).toHaveLength(2);
    expect(callBody.parts[1].type).toBe('text');
    expect(callBody.parts[1].text).toContain('<file name="missing.txt"');
    expect(callBody.parts[1].text).toContain('failed to read attachment');
  });
});
