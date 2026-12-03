/**
 * MCP client for the built-in Gemini provider.
 *
 * Claude, Codex, Vibe and OpenCode receive the session's MCP servers and run
 * the MCP client inside their own CLI. Gemini's tool loop runs in Nimbalyst,
 * so Nimbalyst is its MCP client: this connects to the servers the provider's
 * McpConfigService picked for the session (already narrowed to its MCP
 * allowlist), lists their tools as `mcp__<server>__<tool>` and calls them.
 *
 * Connections are kept per session and reused while the server list is
 * unchanged; a changed list reconnects, and a session idle for
 * IDLE_CLOSE_MS closes its servers (stdio children included).
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  GeminiMcpBridge,
  GeminiToolDefinition,
} from '@nimbalyst/runtime/ai/server/providers/GeminiAntigravityProvider';

const IDLE_CLOSE_MS = 15 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_RESULT_CHARS = 200_000;

interface Connection { name: string; client: Client; tools: GeminiToolDefinition[] }
interface SessionPool { key: string; connections: Map<string, Connection>; timer: ReturnType<typeof setTimeout> | null }

type Transport = SSEClientTransport | StdioClientTransport | StreamableHTTPClientTransport;

/** The transport for one McpConfigService server entry, or null for an entry it cannot reach. */
export function transportFor(
  config: Record<string, any>,
  env: () => Record<string, string>,
  workspacePath?: string,
): Transport | null {
  if (typeof config.url === 'string' && config.url) {
    const headers = (config.headers ?? config.http_headers ?? {}) as Record<string, string>;
    const url = new URL(config.url);
    const kind = String(config.type ?? config.transport ?? 'http').toLowerCase();
    return kind === 'sse'
      ? new SSEClientTransport(url, { requestInit: { headers }, eventSourceInit: { fetch: (u, init) => fetch(u, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } }) } })
      : new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  }
  if (typeof config.command !== 'string' || !config.command) return null;
  return new StdioClientTransport({
    command: config.command,
    args: Array.isArray(config.args) ? config.args.map(String) : [],
    env: { ...env(), ...(config.env ?? {}) },
    // Workspace .mcp.json commands are relative to the workspace, as for the CLIs.
    cwd: typeof config.cwd === 'string' ? config.cwd : workspacePath,
    stderr: 'ignore',
  });
}

/** Model-visible text for an MCP tool result. */
export function resultText(result: any): string {
  const parts: string[] = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item?.type === 'resource' && typeof item.resource?.text === 'string') parts.push(item.resource.text);
    else if (item?.type) parts.push(`[${item.type} content omitted]`);
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  const text = parts.join('\n') || '(no output)';
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[output truncated]` : text;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

export function createGeminiMcpBridge(deps: {
  env: () => Record<string, string>;
  log?: (message: string, error?: unknown) => void;
  connect?: (name: string, config: Record<string, any>, workspacePath?: string) => Promise<Client>;
}): GeminiMcpBridge & { closeAll(): Promise<void> } {
  const pools = new Map<string, SessionPool>();
  const log = deps.log ?? (() => {});

  const connect = deps.connect ?? (async (name: string, config: Record<string, any>, workspacePath?: string) => {
    const transport = transportFor(config, deps.env, workspacePath);
    if (!transport) throw new Error(`${name} has no command or URL`);
    const client = new Client({ name: 'nimbalyst-gemini', version: '1.0.0' });
    await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `Connecting to ${name}`);
    return client;
  });

  const close = async (pool: SessionPool) => {
    if (pool.timer) clearTimeout(pool.timer);
    await Promise.all([...pool.connections.values()].map((c) => c.client.close().catch(() => {})));
    pool.connections.clear();
  };

  const touch = (sessionId: string, pool: SessionPool) => {
    if (pool.timer) clearTimeout(pool.timer);
    pool.timer = setTimeout(() => {
      if (pools.get(sessionId) === pool) pools.delete(sessionId);
      void close(pool);
    }, IDLE_CLOSE_MS);
    (pool.timer as { unref?: () => void }).unref?.();
  };

  return {
    async tools(sessionId, servers, workspacePath) {
      const key = JSON.stringify([servers, workspacePath]);
      let pool = pools.get(sessionId);
      if (pool && pool.key !== key) {
        await close(pool);
        pool = undefined;
      }
      if (!pool) {
        pool = { key, connections: new Map(), timer: null };
        pools.set(sessionId, pool);
        await Promise.all(Object.entries(servers).map(async ([name, config]) => {
          try {
            const client = await connect(name, config as Record<string, any>, workspacePath);
            const listed = await withTimeout(client.listTools(), CONNECT_TIMEOUT_MS, `Listing ${name} tools`);
            const tools = listed.tools.map((tool): GeminiToolDefinition => ({
              type: 'function',
              function: {
                name: `mcp__${name}__${tool.name}`,
                description: tool.description ?? '',
                parameters: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
              },
              // Core session tools the server marks always-load stay in the prompt; the rest defer.
              ...((tool._meta as Record<string, unknown> | undefined)?.['anthropic/alwaysLoad'] === true
                ? { alwaysLoad: true }
                : {}),
            }));
            pool!.connections.set(name, { name, client, tools });
          } catch (error) {
            log(`[Gemini MCP] ${name} unavailable`, error);
          }
        }));
      }
      touch(sessionId, pool);
      return [...pool.connections.values()].flatMap((c) => c.tools);
    },

    async call(sessionId, name, args) {
      const pool = pools.get(sessionId);
      const [, server, ...rest] = name.split('__');
      const connection = pool?.connections.get(server ?? '');
      if (!pool || !connection) return { text: `Error: MCP server for ${name} is not connected.`, isError: true };
      touch(sessionId, pool);
      const result = await withTimeout(
        connection.client.callTool({ name: rest.join('__'), arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS }),
        CALL_TIMEOUT_MS,
        name,
      );
      const text = resultText(result);
      return result?.isError ? { text: `Error: ${text}`, isError: true } : { text, isError: false };
    },

    async closeAll() {
      const all = [...pools.values()];
      pools.clear();
      await Promise.all(all.map(close));
    },
  };
}
