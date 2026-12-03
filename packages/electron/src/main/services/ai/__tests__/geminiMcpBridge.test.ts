// @vitest-environment node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createGeminiMcpBridge, resultText, transportFor } from '../geminiMcpBridge';

async function connected(name: string): Promise<Client> {
  const server = new McpServer({ name, version: '1.0.0' });
  server.tool('echo', 'Echo text back', { text: z.string() }, async ({ text }) => ({ content: [{ type: 'text', text: `${name}: ${text}` }] }));
  server.tool('fail', 'Always fails', {}, async () => ({ isError: true, content: [{ type: 'text', text: 'nope' }] }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

describe('Gemini MCP bridge', () => {
  it('lists each server tool as mcp__<server>__<tool> and calls it on that server', async () => {
    const connect = vi.fn(async (name: string) => connected(name));
    const bridge = createGeminiMcpBridge({ env: () => ({}), connect });
    const servers = { 'context-mode': { command: 'x' }, gopls: { command: 'y' } };

    const tools = await bridge.tools('s1', servers);
    expect(tools.map((t) => t.function.name).sort()).toEqual([
      'mcp__context-mode__echo', 'mcp__context-mode__fail', 'mcp__gopls__echo', 'mcp__gopls__fail',
    ]);
    expect(tools[0].function.parameters).toMatchObject({ type: 'object' });

    expect(await bridge.call('s1', 'mcp__gopls__echo', { text: 'hi' })).toEqual({ text: 'gopls: hi', isError: false });
    expect(await bridge.call('s1', 'mcp__gopls__fail', {})).toEqual({ text: 'Error: nope', isError: true });
    expect((await bridge.call('s2', 'mcp__gopls__echo', { text: 'hi' })).isError).toBe(true);

    // Same list: connections are reused. A changed list reconnects.
    await bridge.tools('s1', servers);
    expect(connect).toHaveBeenCalledTimes(2);
    const narrowed = await bridge.tools('s1', { 'context-mode': { command: 'x' } });
    expect(narrowed.map((t) => t.function.name)).toEqual(['mcp__context-mode__echo', 'mcp__context-mode__fail']);
    expect(connect).toHaveBeenCalledTimes(3);
    await bridge.closeAll();
  });

  it('leaves out a server that fails to connect', async () => {
    const log = vi.fn();
    const bridge = createGeminiMcpBridge({
      env: () => ({}),
      log,
      connect: async (name) => { if (name === 'broken') throw new Error('spawn failed'); return connected(name); },
    });
    const tools = await bridge.tools('s', { broken: { command: 'x' }, ok: { command: 'y' } });
    expect(tools.map((t) => t.function.name)).toEqual(['mcp__ok__echo', 'mcp__ok__fail']);
    expect(log).toHaveBeenCalledWith('[Gemini MCP] broken unavailable', expect.any(Error));
    await bridge.closeAll();
  });

  it('picks the transport from the server entry and renders results as text', () => {
    expect(transportFor({ command: 'node', args: ['s.js'] }, () => ({}))?.constructor.name).toBe('StdioClientTransport');
    expect(transportFor({ type: 'http', url: 'http://127.0.0.1:1/mcp' }, () => ({}))?.constructor.name).toBe('StreamableHTTPClientTransport');
    expect(transportFor({ type: 'sse', url: 'http://127.0.0.1:1/sse' }, () => ({}))?.constructor.name).toBe('SSEClientTransport');
    expect(transportFor({}, () => ({}))).toBeNull();
    // A workspace .mcp.json command such as `python3 scripts/x.py` starts in the workspace.
    const stdio = transportFor({ command: 'python3', args: ['scripts/x.py'] }, () => ({}), '/ws') as unknown as { _serverParams: { cwd?: string } };
    expect(stdio._serverParams.cwd).toBe('/ws');
    expect(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'image', data: '' }] })).toBe('a\n[image content omitted]');
    expect(resultText({ content: [], structuredContent: { n: 1 } })).toBe('{"n":1}');
  });
});
