import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The native agy PreToolUse hook asks the Nimbalyst session for the project
 * hooks' verdict over this socket. agy hands a hook's `deny` reason to the
 * model as the tool error and the turn continues; an ACP permission reply has
 * no reason, and agy ends the turn on a rejected call.
 */
export const ANTIGRAVITY_HOOK_SOCKET_ENV = 'NIMBALYST_AGY_HOOK_SOCKET';
/** agy's limit for the native hook; project hooks may take up to a minute each. */
export const ANTIGRAVITY_HOOK_TIMEOUT_SEC = 120;
const MAX_PAYLOAD = 16 * 1024 * 1024;

export type AntigravityHookVerdict = { decision: 'deny'; reason: string } | { decision: 'force_ask' };
export interface AntigravityNativeToolCall {
  conversationId?: string;
  name: string;
  args: Record<string, unknown>;
}

const FORCE_ASK: AntigravityHookVerdict = { decision: 'force_ask' };

// agy reads one flat JSON object from stdout and ignores a hook that exits
// non-zero, so this always exits 0. Without an answer it forces the ACP
// approval request, where the host runs the project hooks again.
export const antigravityHookClientScript = `const fs = require('node:fs');
const net = require('node:net');
const ask = JSON.stringify({ decision: 'force_ask' });
let settled = false;
function done(text) {
  if (settled) return;
  settled = true;
  process.stdout.write(text + '\\n', () => process.exit(0));
}
const socket = process.env.${ANTIGRAVITY_HOOK_SOCKET_ENV};
if (!socket) {
  done(ask);
} else {
  setTimeout(() => done(ask), ${(ANTIGRAVITY_HOOK_TIMEOUT_SEC - 10) * 1000}).unref();
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch {}
  let reply = '';
  const client = net.connect(socket, () => client.end(input));
  client.setEncoding('utf8');
  client.on('data', (chunk) => { reply += chunk; });
  client.on('end', () => {
    try {
      const verdict = JSON.parse(reply);
      done(verdict && verdict.decision === 'deny'
        ? JSON.stringify({ decision: 'deny', reason: String(verdict.reason || 'Blocked by a project hook.') })
        : ask);
    } catch {
      done(ask);
    }
  });
  client.on('error', () => done(ask));
}
`;

function toolCallOf(payload: unknown): AntigravityNativeToolCall | undefined {
  const value = payload as { conversationId?: unknown; toolCall?: { name?: unknown; args?: unknown } } | null;
  const name = value?.toolCall?.name;
  if (typeof name !== 'string' || !name) return undefined;
  const args = value?.toolCall?.args;
  return {
    conversationId: typeof value?.conversationId === 'string' ? value.conversationId : undefined,
    name,
    args: args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {},
  };
}

/** One private socket per agy process; `start` is idempotent until `close`. */
export class AntigravityHookBridge {
  private server?: Server;
  private socketPath?: string;
  private directory?: string;

  constructor(private readonly decide: (call: AntigravityNativeToolCall) => Promise<AntigravityHookVerdict>) {}

  start(): string {
    if (this.socketPath) return this.socketPath;
    let socketPath: string;
    if (process.platform === 'win32') {
      socketPath = `\\\\.\\pipe\\nimbalyst-agy-${randomUUID()}`;
    } else {
      // mkdtemp creates the directory 0700, so only this user can connect.
      this.directory = mkdtempSync(join(tmpdir(), 'nimbalyst-agy-'));
      socketPath = join(this.directory, 'hook.sock');
    }
    this.socketPath = socketPath;
    // The client half-closes after sending the call; keep the reply side open.
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      let input = '';
      socket.setEncoding('utf8');
      socket.on('error', () => socket.destroy());
      socket.on('data', (chunk) => {
        input += chunk;
        if (input.length > MAX_PAYLOAD) socket.end(JSON.stringify(FORCE_ASK));
      });
      socket.on('end', () => {
        if (socket.writableEnded) return;
        let call: AntigravityNativeToolCall | undefined;
        try { call = toolCallOf(JSON.parse(input)); } catch { call = undefined; }
        const verdict = call ? this.decide(call).catch(() => FORCE_ASK) : Promise.resolve(FORCE_ASK);
        void verdict.then((answer) => {
          if (!socket.destroyed) socket.end(JSON.stringify(answer));
        });
      });
    });
    server.on('error', (error) => console.error('[AntigravityHookBridge] socket error', error));
    server.listen(socketPath);
    server.unref();
    this.server = server;
    return socketPath;
  }

  close(): void {
    this.server?.close();
    this.server = undefined;
    this.socketPath = undefined;
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
  }
}
