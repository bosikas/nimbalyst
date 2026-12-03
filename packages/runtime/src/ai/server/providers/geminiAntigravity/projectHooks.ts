/**
 * Project hooks for the built-in Gemini provider.
 *
 * Gemini runs its tools inside Nimbalyst, so no agent CLI reads the project's
 * hook files. To give a Gemini session the same guards as Claude Code, this
 * runs the Claude-format hooks in `<workspace>/.claude/settings.json`:
 *
 * - PreToolUse around `run_command` (as `Bash`), `write_file` (as `Write`) and
 *   `read_file` (as `Read`). Exit code 2 or a `permissionDecision: "deny"`
 *   blocks the call; anything else lets it run.
 * - Stop when the turn ends. A `decision: "block"` reason goes back to the
 *   model as one more user message, once per turn (`stop_hook_active` is how
 *   Claude marks that second stop; the provider does not stop-check it).
 *
 * Only `settings.json` is read, not `settings.local.json`: local hooks belong
 * to the user's Claude Code setup (for example context-mode, whose tools a
 * Gemini session does not have). Hooks receive `CLAUDE_PROJECT_DIR` and the
 * Nimbalyst session id as `session_id`. A hook that fails to start, times out
 * or prints something unparsable never blocks.
 */

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

interface HookCommand { type?: string; command?: string; timeout?: number }
interface HookEntry { matcher?: string; hooks?: HookCommand[] }

const CLAUDE_TOOL: Record<string, string> = { run_command: 'Bash', write_file: 'Write', read_file: 'Read' };
const DEFAULT_TIMEOUT_SEC = 60;
const MAX_OUTPUT = 64 * 1024;

/** The Claude Code name and input for a Gemini tool call, or null when no hook applies. */
export function claudeToolCall(
  name: string,
  args: Record<string, unknown>,
  workspacePath: string,
): { tool_name: string; tool_input: Record<string, unknown> } | null {
  const toolName = CLAUDE_TOOL[name];
  if (!toolName) return null;
  if (toolName === 'Bash') return { tool_name: toolName, tool_input: { command: args.command } };
  const file = typeof args.path === 'string' ? path.resolve(workspacePath, args.path) : undefined;
  return {
    tool_name: toolName,
    tool_input: toolName === 'Write' ? { file_path: file, content: args.content } : { file_path: file },
  };
}

async function hookEntries(workspacePath: string, event: 'PreToolUse' | 'Stop'): Promise<HookEntry[]> {
  try {
    const settings = JSON.parse(await fs.readFile(path.join(workspacePath, '.claude', 'settings.json'), 'utf8'));
    const entries = settings?.hooks?.[event];
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function matches(matcher: string | undefined, tool: string): boolean {
  if (!matcher || matcher === '*') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}

/** Run one hook command with the payload on stdin. */
export function runHookCommand(
  command: string,
  timeoutSec: number | undefined,
  payload: Record<string, unknown>,
  workspacePath: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const child = spawn(command, {
      cwd: workspacePath,
      shell: true,
      env: { ...process.env, CLAUDE_PROJECT_DIR: workspacePath },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, (timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000);
    child.stdout.on('data', (d) => { if (stdout.length < MAX_OUTPUT) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < MAX_OUTPUT) stderr += d; });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function parse(stdout: string): Record<string, any> {
  try {
    const value = JSON.parse(stdout.trim() || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

async function runEvent(
  workspacePath: string,
  event: 'PreToolUse' | 'Stop',
  tool: string | null,
  payload: Record<string, unknown>,
  verdict: (result: { code: number | null; stdout: string; stderr: string }) => string | null,
  firstOnly: boolean,
): Promise<string[]> {
  const reasons: string[] = [];
  for (const entry of await hookEntries(workspacePath, event)) {
    if (tool !== null && !matches(entry.matcher, tool)) continue;
    for (const hook of entry.hooks ?? []) {
      if (hook.type !== 'command' || typeof hook.command !== 'string') continue;
      const reason = verdict(await runHookCommand(hook.command, hook.timeout, payload, workspacePath));
      if (reason) {
        reasons.push(reason);
        if (firstOnly) return reasons;
      }
    }
  }
  return reasons;
}

/** The reason a project PreToolUse hook denies this Gemini tool call, else null. */
export async function preToolUseDenial(
  sessionId: string,
  workspacePath: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  const call = claudeToolCall(name, args, workspacePath);
  if (!call) return null;
  const payload = { session_id: sessionId, cwd: workspacePath, hook_event_name: 'PreToolUse', ...call };
  const [reason] = await runEvent(workspacePath, 'PreToolUse', call.tool_name, payload, (r) => {
    if (r.code === 2) return r.stderr.trim() || 'Blocked by a project hook.';
    const out = parse(r.stdout);
    const specific = out.hookSpecificOutput ?? {};
    if (specific.permissionDecision === 'deny') return String(specific.permissionDecisionReason || 'Blocked by a project hook.');
    if (out.decision === 'block') return String(out.reason || 'Blocked by a project hook.');
    return null;
  }, true);
  return reason ?? null;
}

/**
 * Reasons the project's Stop hooks give to continue the turn. The hooks read a
 * Claude-format transcript holding the turn's prompt and final text.
 */
export async function stopHookReasons(
  sessionId: string,
  workspacePath: string,
  prompt: string,
  finalText: string,
): Promise<string[]> {
  if ((await hookEntries(workspacePath, 'Stop')).length === 0) return [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nimbalyst-gemini-stop-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  try {
    await fs.writeFile(transcriptPath, [
      { type: 'user', message: { role: 'user', content: prompt } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: finalText }] } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    const payload = {
      session_id: sessionId,
      cwd: workspacePath,
      hook_event_name: 'Stop',
      transcript_path: transcriptPath,
      stop_hook_active: false,
      last_assistant_message: finalText,
    };
    return await runEvent(workspacePath, 'Stop', null, payload, (r) => {
      if (r.code === 2) return r.stderr.trim() || null;
      const out = parse(r.stdout);
      return out.decision === 'block' && out.reason ? String(out.reason) : null;
    }, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
