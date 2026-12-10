import { unwrapShellCommand } from './unwrapShellCommand';

/**
 * What a tool call did, read the same way for every provider.
 *
 * Claude names tools `Bash` and `Read`. Codex sends `command_execution`, `file_change`
 * and `sleep`, sometimes with the shell wrapper still around the command. ACP agents
 * such as Mistral Vibe send a human title as the name ("bash: git status",
 * "Reading src/a.ts", "Writing 5 todos") and MCP ids as `mcp_<server>.<tool>`.
 * The transcript labels, icons and step summaries all read this one description,
 * so no provider shows raw ids where another shows plain words. Display only.
 */
export type ToolKind =
  | 'read' | 'write' | 'edit' | 'search' | 'command' | 'process'
  | 'message' | 'wait' | 'todo' | 'toolSearch' | 'mcp' | 'other';

export interface ToolIdentity {
  kind: ToolKind;
  /** Short sentence-case name: "Run command", "Read file", "Backlog get". */
  label: string;
  /** MCP server in plain words ("Nimbalyst backlog"), when the tool came from one. */
  server?: string;
  /** The file, command or query the call acted on, when known. */
  target: string;
  /**
   * The agent's own one-line account of a command ("Run backlog server tests").
   * Claude sends it with every shell call; other providers rarely do.
   */
  summary?: string;
}

interface ToolLike {
  toolName?: string;
  toolDisplayName?: string;
  arguments?: Record<string, unknown> | unknown;
  targetFilePath?: string | null;
}

/**
 * A command as a reader scans it: agents prefix nearly every call with
 * `cd <checkout> &&`, which pushes the actual command out of a one-line row.
 */
export function readableCommand(command: string): string {
  return command.trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, '');
}

/** A long absolute path keeps its last three segments: `…/internal/gpapp/x.go`. */
export function compactPath(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return path.startsWith('/') && parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path;
}

const SHELL_WRAPPER_NAME =/^(?:\/(?:bin|usr\/bin)\/)?(?:bash|zsh|sh)\s+-l?c\s+[\s\S]+$/;

const sentence = (raw: string) => {
  const words = raw.split(/[-_\s]+/).filter(Boolean).join(' ');
  return words ? words[0].toUpperCase() + words.slice(1) : '';
};

/** `mcp__server__tool` (Claude, Codex, Gemini) or `mcp_server.tool` (Vibe). */
export function splitMcpToolName(name: string): { server: string; tool: string } | null {
  const parts = name.split('__').filter(Boolean);
  if (parts.length >= 3 && parts[0].toLowerCase() === 'mcp') return { server: parts[1], tool: parts.slice(2).join('__') };
  const dotted = /^mcp_([^.\s]+)\.([^\s]+)$/i.exec(name);
  if (dotted) return { server: dotted[1], tool: dotted[2] };
  return null;
}

const stringArg = (args: Record<string, unknown>, ...keys: string[]) => {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value) && value.every(v => typeof v === 'string') && value.length) return value.join(' ');
  }
  return '';
};

/** A short single-line description reads as a label; anything longer stays in the card. */
const commandSummary = (args: Record<string, unknown>) => {
  const value = typeof args.description === 'string' ? args.description.trim() : '';
  return value && !value.includes('\n') && value.length <= 120 ? value : '';
};

const BASE_KINDS:Array<[RegExp, ToolKind, string]> = [
  [/^(read|read_file|view)$/, 'read', 'Read file'],
  [/^(bash|shell|command_execution|exec_command|execute_command|run_shell_command|local_shell)$/, 'command', 'Run command'],
  [/^(write|write_file|create_file)$/, 'write', 'Write file'],
  [/^(edit|multiedit|multi_edit|apply_patch|file_change|edit_file|replace|str_replace)$/, 'edit', 'Edit file'],
  [/^(grep|glob|search|search_files|web_search|find_files|list_files|ls)$/, 'search', 'Search'],
  [/^(session_send_prompt|send_prompt|send_message)$/, 'message', 'Send prompt'],
  [/^(sleep|wait)$/, 'wait', 'Wait'],
  [/^(todowrite|todo_write|update_plan)$/, 'todo', 'Update plan'],
  [/^(toolsearch|tool_search)$/, 'toolSearch', 'Load tools'],
];

export function identifyTool(tool: ToolLike | undefined): ToolIdentity {
  const name = (tool?.toolName ?? '').trim();
  const args = (tool?.arguments && typeof tool.arguments === 'object' ? tool.arguments : {}) as Record<string, unknown>;
  const path = (tool?.targetFilePath ?? '').trim() || stringArg(args, 'file_path', 'filePath', 'path', 'Path', 'file');
  const command = () => unwrapShellCommand(stringArg(args, 'command', 'cmd', 'rawCommand') || '');

  // ACP titles (Vibe and other ACP agents): the name is a sentence.
  let m: RegExpExecArray | null;
  if ((m = /^bash:\s*([\s\S]*)$/i.exec(name))) return { kind: 'command', label: 'Run command', target: command() || unwrapShellCommand(m[1]) };
  if (/^Starting\s/.test(name) && stringArg(args, 'command')) return { kind: 'command', label: 'Start command', target: command() };
  if (/^Reading output from process\b/i.test(name)) return { kind: 'process', label: 'Check command output', target: '' };
  if (/^Writing\s+\d+\s+todos?$/i.test(name)) return { kind: 'todo', label: 'Update plan', target: '' };
  if (/^Searching for relevant tools$/i.test(name)) return { kind: 'toolSearch', label: 'Load tools', target: '' };
  if ((m = /^Reading\s+(.+)$/.exec(name)) && (path || m[1])) return { kind: 'read', label: 'Read file', target: path || m[1] };
  if ((m = /^Writing\s+(.+)$/.exec(name)) && (path || m[1])) return { kind: 'write', label: 'Write file', target: path || m[1] };
  // Historical sessions stored the raw shell wrapper as the tool name.
  if (SHELL_WRAPPER_NAME.test(name)) return { kind: 'command', label: 'Run command', target: command() || unwrapShellCommand(name) };

  const mcp = splitMcpToolName(name);
  const base = (mcp ? mcp.tool : name).toLowerCase();
  for (const [pattern, kind, label] of BASE_KINDS) {
    if (!pattern.test(base)) continue;
    const target = kind === 'command' ? command()
      : kind === 'search' ? stringArg(args, 'pattern', 'query', 'searchTerm')
      : kind === 'message' ? stringArg(args, 'sessionName', 'sessionTitle', 'targetSessionName', 'target', 'sessionId', 'targetSessionId')
      : kind === 'read' || kind === 'write' || kind === 'edit' ? path
      : '';
    const summary = kind === 'command' ? commandSummary(args) : '';
    return { kind, label: kind === 'edit' && base.includes('write') ? 'Write file' : label, target, ...(summary ? { summary } : {}), ...(mcp ? { server: sentence(mcp.server) } : {}) };
  }
  if (mcp) return { kind: 'mcp', label: sentence(mcp.tool), server: sentence(mcp.server), target: '' };
  const display = (tool?.toolDisplayName ?? '').trim();
  return { kind: 'other', label: display && display !== name && !splitMcpToolName(display) ? display : (name ? sentence(name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()) : 'Tool call'), target: '' };
}

/** Material Symbols icon for a tool's kind. */
export function toolKindIcon(kind: ToolKind): string {
  switch (kind) {
    case 'read': return 'description';
    case 'write': case 'edit': return 'edit_note';
    case 'search': return 'search';
    case 'command': case 'process': return 'terminal';
    case 'message': return 'send';
    case 'wait': return 'schedule';
    case 'todo': return 'checklist';
    case 'toolSearch': return 'manage_search';
    case 'mcp': return 'extension';
    default: return 'build';
  }
}
