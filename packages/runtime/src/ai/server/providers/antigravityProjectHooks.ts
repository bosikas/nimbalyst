/**
 * Project hooks for Antigravity CLI over ACP. Nimbalyst answers native tool
 * permission requests and runs the project's Claude-format hook commands.
 *
 * To give those sessions the same checks as Claude Code, this runs the
 * Claude-format hooks in `<workspace>/.claude/settings.json` for every event
 * the other agents run:
 *
 * - SessionStart once per session; its context goes to the first prompt.
 * - UserPromptSubmit per turn; a block refuses the turn, context is added.
 * - PreToolUse before a tool runs. Exit code 2, `permissionDecision: "deny"`
 *   or `decision: "block"` blocks the call; anything else lets it run.
 * - PostToolUse after a successful tool, PostToolUseFailure after a failed
 *   one; their context (or block reason) goes back with the tool result.
 * - Stop when the turn ends. A `decision: "block"` reason goes back to the
 *   model as one more user message, once per turn.
 *
 * Tools are matched under their Claude Code names (`claudeToolCall`); MCP
 * tools keep their `mcp__<server>__<tool>` name, as in Claude Code.
 *
 * Only `settings.json` is read, not `settings.local.json`: local hooks belong
 * to the user's Claude Code setup. Hooks receive `CLAUDE_PROJECT_DIR` and the
 * Nimbalyst session id as `session_id`. A hook that fails to start, times out
 * or prints something unparsable never blocks.
 */

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

interface HookCommand { type?: string; command?: string; timeout?: number }
interface HookEntry { matcher?: string; hooks?: HookCommand[] }

export type ProjectHookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'Stop';

/** What one event's hooks decided: a block reason, and context for the model. */
export interface ProjectHookOutcome { block: string | null; blocks: string[]; context: string[] }

/** A tool call of the turn, for the Stop hooks' transcript. */
export interface TurnToolCall { id: string; name: string; input: Record<string, unknown>; isError?: boolean }

const CLAUDE_TOOL: Record<string, string> = {
  run_command: 'Bash',
  write_file: 'Write',
  read_file: 'Read',
  list_files: 'Glob',
  search_files: 'Grep',
};
const DEFAULT_TIMEOUT_SEC = 60;
const MAX_OUTPUT = 64 * 1024;

/** The Claude Code name and input for a Gemini tool call, or null when no hook applies. */
export function claudeToolCall(
  name: string,
  args: Record<string, unknown>,
  workspacePath: string,
): { tool_name: string; tool_input: Record<string, unknown> } | null {
  if (name.startsWith('mcp__')) return { tool_name: name, tool_input: { ...args } };
  const toolName = CLAUDE_TOOL[name];
  if (!toolName) return null;
  if (toolName === 'Bash') return { tool_name: toolName, tool_input: { command: args.command } };
  if (toolName === 'Glob' || toolName === 'Grep') {
    const dir = typeof args.path === 'string' ? path.resolve(workspacePath, args.path) : workspacePath;
    return { tool_name: toolName, tool_input: { ...args, path: dir } };
  }
  const file = typeof args.path === 'string' ? path.resolve(workspacePath, args.path) : undefined;
  return {
    tool_name: toolName,
    tool_input: toolName === 'Write' ? { file_path: file, content: args.content } : { file_path: file },
  };
}

async function hookEntries(workspacePath: string, event: ProjectHookEvent): Promise<HookEntry[]> {
  try {
    const settings = JSON.parse(await fs.readFile(path.join(workspacePath, '.claude', 'settings.json'), 'utf8'));
    const entries = settings?.hooks?.[event];
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/** True when the workspace defines hooks for this event. */
export async function hasProjectHooks(workspacePath: string, event: ProjectHookEvent): Promise<boolean> {
  return (await hookEntries(workspacePath, event)).length > 0;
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

function parse(stdout: string): Record<string, any> | null {
  try {
    const value = JSON.parse(stdout.trim() || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return null;
  }
}

/** One hook's verdict under Claude Code's rules for the event. */
function verdict(
  event: ProjectHookEvent,
  r: { code: number | null; stdout: string; stderr: string },
): { block: string | null; context: string | null } {
  const fallback = 'Blocked by a project hook.';
  if (r.code === 2) {
    const reason = r.stderr.trim();
    if (event === 'Stop') return { block: reason || null, context: null };
    if (event === 'PostToolUse' || event === 'PostToolUseFailure') return { block: null, context: reason || null };
    if (event === 'SessionStart') return { block: null, context: null };
    return { block: reason || fallback, context: null };
  }
  if (r.code !== 0) return { block: null, context: null };
  const out = parse(r.stdout);
  // SessionStart and UserPromptSubmit add plain stdout as context, as in Claude Code.
  if (out === null) {
    const text = r.stdout.trim();
    return { block: null, context: text && (event === 'SessionStart' || event === 'UserPromptSubmit') ? text : null };
  }
  const specific = out.hookSpecificOutput ?? {};
  const context = typeof specific.additionalContext === 'string' && specific.additionalContext.trim()
    ? specific.additionalContext
    : null;
  if (event === 'PreToolUse') {
    if (specific.permissionDecision === 'deny') return { block: String(specific.permissionDecisionReason || fallback), context };
    if (out.decision === 'block') return { block: String(out.reason || fallback), context };
    return { block: null, context };
  }
  if (out.decision === 'block') {
    const reason = out.reason ? String(out.reason) : null;
    if (event === 'PostToolUse' || event === 'PostToolUseFailure') return { block: null, context: reason ?? context };
    if (event === 'Stop') return { block: reason, context: null };
    return { block: reason || fallback, context };
  }
  return { block: null, context };
}

/**
 * Run the workspace's hooks for one event. `tool` filters by matcher (tool
 * events only). Every event but Stop stops at the first block; Stop collects
 * every hook's block reason in `blocks`.
 */
export async function runProjectHooks(
  workspacePath: string,
  event: ProjectHookEvent,
  payload: Record<string, unknown>,
  tool: string | null = null,
): Promise<ProjectHookOutcome> {
  const blocks: string[] = [];
  const context: string[] = [];
  const full = { cwd: workspacePath, ...payload, hook_event_name: event };
  for (const entry of await hookEntries(workspacePath, event)) {
    if (tool !== null && !matches(entry.matcher, tool)) continue;
    for (const hook of entry.hooks ?? []) {
      if (hook.type !== 'command' || typeof hook.command !== 'string') continue;
      const v = verdict(event, await runHookCommand(hook.command, hook.timeout, full, workspacePath));
      if (v.context) context.push(v.context);
      if (v.block) {
        blocks.push(v.block);
        if (event !== 'Stop') return { block: v.block, blocks, context };
      }
    }
  }
  return { block: blocks.length ? blocks.join('\n\n') : null, blocks, context };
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
  return (await runProjectHooks(workspacePath, 'PreToolUse', { session_id: sessionId, ...call }, call.tool_name)).block;
}

/** Context the project's PostToolUse (or PostToolUseFailure) hooks add to a Gemini tool result. */
export async function postToolUseContext(
  sessionId: string,
  workspacePath: string,
  name: string,
  args: Record<string, unknown>,
  result: string,
  failed: boolean,
): Promise<string[]> {
  const call = claudeToolCall(name, args, workspacePath);
  if (!call) return [];
  const event = failed ? 'PostToolUseFailure' : 'PostToolUse';
  const payload = failed
    ? { session_id: sessionId, ...call, error: result }
    : { session_id: sessionId, ...call, tool_response: result };
  return (await runProjectHooks(workspacePath, event, payload, call.tool_name)).context;
}

/** Folders the other CLIs read skills from, first match wins per skill name. */
const SKILL_FOLDERS = ['.agents/skills', '.claude/skills'];
const MAX_SKILL_DESCRIPTION = 600;

/** `name` and `description` from a SKILL.md front matter. */
export function skillFrontMatter(text: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: { name?: string; description?: string } = {};
  const lines = (match?.[1] ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const field = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!field) continue;
    const key = field[1] as 'name' | 'description';
    const raw = field[2].trim();
    if (/^[|>][+-]?$/.test(raw)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i++;
        if (lines[i].trim()) block.push(lines[i].trim());
      }
      out[key] = block.join(' ');
    } else {
      out[key] = raw.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return out;
}

/**
 * The workspace skills, listed as Claude Code, Codex, Vibe and OpenCode list
 * them, for agents with no skill loader of their own (Gemini, Antigravity CLI).
 * The model reads a skill's SKILL.md with its read tool; the role guard
 * (PreToolUse on Read) keeps an AWM role to its own skills, as on the others.
 */
export async function workspaceSkillIndex(workspacePath: string): Promise<string | null> {
  const skills = new Map<string, string>();
  for (const folder of SKILL_FOLDERS) {
    let names: string[] = [];
    try { names = (await fs.readdir(path.join(workspacePath, folder))).sort(); } catch { continue; }
    for (const dir of names) {
      const file = path.join(folder, dir, 'SKILL.md');
      let text: string;
      try { text = await fs.readFile(path.join(workspacePath, file), 'utf8'); } catch { continue; }
      const meta = skillFrontMatter(text);
      const name = meta.name || dir;
      if (skills.has(name)) continue;
      const description = (meta.description ?? '').slice(0, MAX_SKILL_DESCRIPTION);
      skills.set(name, `- ${name}: ${description} (${file})`);
    }
  }
  if (skills.size === 0) return null;
  return [
    'Skills in this workspace. When a task matches one, read its SKILL.md with your read tool first and follow it:',
    ...skills.values(),
  ].join('\n');
}

const MAX_INSTRUCTIONS_BYTES = 64 * 1024;

async function readInstructionFile(file: string): Promise<string | null> {
  try {
    const text = (await fs.readFile(file, 'utf8')).trim();
    return text ? text.slice(0, MAX_INSTRUCTIONS_BYTES) : null;
  } catch {
    return null;
  }
}

/**
 * The default instructions the other CLIs load on their own, for the built-in
 * Gemini provider, whose language server reads none: the user's
 * `~/.gemini/GEMINI.md` (as Codex reads `~/.codex/AGENTS.md`) and the
 * workspace's `AGENTS.md` (as Codex, Vibe, OpenCode and the Antigravity CLI
 * read it; Claude Code reaches it through `CLAUDE.md`). Symlinks are followed.
 */
export async function projectInstructions(workspacePath: string, home: string = os.homedir()): Promise<string | null> {
  const parts: string[] = [];
  const user = await readInstructionFile(path.join(home, '.gemini', 'GEMINI.md'));
  if (user) parts.push(`# User instructions (~/.gemini/GEMINI.md)\n\n${user}`);
  const project = await readInstructionFile(path.join(workspacePath, 'AGENTS.md'));
  if (project) parts.push(`# Project instructions (AGENTS.md in ${workspacePath})\n\n${project}`);
  return parts.length ? parts.join('\n\n') : null;
}

/** SessionStart context for a new session. */
export async function sessionStartContext(sessionId: string, workspacePath: string): Promise<string[]> {
  return (await runProjectHooks(workspacePath, 'SessionStart', { session_id: sessionId, source: 'startup' })).context;
}

/** UserPromptSubmit: a block reason refuses the turn; context goes with the prompt. */
export async function userPromptSubmit(
  sessionId: string,
  workspacePath: string,
  prompt: string,
): Promise<ProjectHookOutcome> {
  return runProjectHooks(workspacePath, 'UserPromptSubmit', { session_id: sessionId, prompt });
}

/** Prepend hook context to a prompt, as Claude Code adds it before the model sees the turn. */
export function withHookContext(prompt: string, context: string[]): string {
  return context.length ? `${context.join('\n\n')}\n\n${prompt}` : prompt;
}

/**
 * Reasons the project's Stop hooks give to continue the turn. The hooks read a
 * Claude-format transcript holding the turn's prompt, its tool calls and the
 * final text.
 */
export async function stopHookReasons(
  sessionId: string,
  workspacePath: string,
  prompt: string,
  finalText: string,
  toolCalls: TurnToolCall[] = [],
): Promise<string[]> {
  if (!(await hasProjectHooks(workspacePath, 'Stop'))) return [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nimbalyst-hook-stop-'));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  try {
    const rows: unknown[] = [{ type: 'user', message: { role: 'user', content: prompt } }];
    for (const call of toolCalls) {
      rows.push({ type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', id: call.id, name: call.name, input: call.input },
      ] } });
      rows.push({ type: 'user', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: call.id, is_error: !!call.isError },
      ] } });
    }
    rows.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: finalText }] } });
    await fs.writeFile(transcriptPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const outcome = await runProjectHooks(workspacePath, 'Stop', {
      session_id: sessionId,
      transcript_path: transcriptPath,
      stop_hook_active: false,
      last_assistant_message: finalText,
    });
    return outcome.blocks;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
