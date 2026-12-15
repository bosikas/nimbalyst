import type { ProtocolEvent } from '../ProtocolInterface';
import { mapGrokAcpSessionUpdate } from './GrokBuildRecordMapper';
import { mapVibeSessionUpdate } from './MistralVibeRecordMapper';

const toolNames = { edit: 'Edit', read: 'Read', execute: 'Bash' } as const;
const nativeTools: Readonly<Record<string, string>> = {
  activate_skill: 'Skill',
  define_subagent: 'Agent',
  edit_file: 'Edit',
  find_by_name: 'Glob',
  grep_search: 'Grep',
  invoke_subagent: 'Agent',
  list_dir: 'LS',
  load_skill: 'Skill',
  read_file: 'Read',
  replace_file_content: 'Edit',
  run_command: 'Bash',
  run_workflow: 'Agent',
  search_web: 'WebSearch',
  swarm: 'Agent',
  view_file: 'Read',
  write_file: 'Write',
  write_to_file: 'Write',
};

const REPLAY_MCP_SERVERS: readonly string[] = [
  'nimbalyst-sessionarchive',
  'nimbalyst-workoverview',
  'nimbalyst-situational',
  'nimbalyst-trackers',
  'nimbalyst-prreview',
  'nimbalyst-backlog',
  'nimbalyst-runtime',
  'nimbalyst-host',
  'nimbalyst-awm',
  'context-mode',
  'nimbalyst',
];

export function normalizeAntigravityToolInput(input: Record<string, unknown>): Record<string, unknown> {
  if (typeof input.ServerName === 'string' && typeof input.ToolName === 'string'
    && input.Arguments && typeof input.Arguments === 'object' && !Array.isArray(input.Arguments)) {
    return input.Arguments as Record<string, unknown>;
  }
  // The host's project hooks and permission rules use file_path, path, pattern, and command.
  const filePath = typeof input.Path === 'string' ? input.Path
    : typeof input.TargetFile === 'string' ? input.TargetFile
    : typeof input.FilePath === 'string' ? input.FilePath
    : undefined;
  const searchDir = typeof input.SearchDirectory === 'string' ? input.SearchDirectory
    : typeof input.SearchPath === 'string' ? input.SearchPath
    : undefined;
  const pattern = typeof input.Pattern === 'string' ? input.Pattern
    : typeof input.Query === 'string' ? input.Query
    : undefined;
  return {
    ...input,
    ...(filePath && !input.file_path ? { file_path: filePath } : {}),
    ...(searchDir && !input.path ? { path: searchDir } : {}),
    ...(pattern && !input.pattern ? { pattern } : {}),
    ...(typeof input.CommandLine === 'string' && !input.command ? { command: input.CommandLine } : {}),
    ...(typeof input.SkillName === 'string' && !input.skill ? { skill: input.SkillName } : {}),
    ...(typeof input.TypeName === 'string' && !input.subagent_type ? { subagent_type: input.TypeName } : {}),
  };
}

export function normalizeAntigravityToolName(
  title: string, mcpNames: readonly string[], rawInput: unknown, rawName: unknown,
): string {
  const input = rawInput as { ServerName?: unknown; ToolName?: unknown } | undefined;
  if (typeof input?.ServerName === 'string' && typeof input.ToolName === 'string') {
    return `mcp__${input.ServerName}__${input.ToolName}`;
  }
  const reportedName = title.replace(/^Run /, '');
  const nativeName = reportedName.startsWith('mcp_')
    ? reportedName
    : typeof rawName === 'string' ? rawName : reportedName;
  if (nativeName.startsWith('mcp__')) return nativeName;
  if (!nativeName.startsWith('mcp_')) return Object.hasOwn(nativeTools, nativeName) ? nativeTools[nativeName] : title;
  // agy separates names with a single underscore. Use the actual server set
  // rather than splitting on an underscore that may be part of a server name.
  const qualified = nativeName.slice(4);
  const server = mcpNames.reduce<string | undefined>((best, name) =>
    qualified.startsWith(`${name}_`) && qualified.length > name.length + 1
      && name.length > (best?.length ?? 0) ? name : best, undefined);
  return server ? `mcp__${server}__${qualified.slice(server.length + 1)}` : title;
}

export function mapAntigravitySessionUpdate(update: Record<string, unknown>, workspacePath: string): ProtocolEvent[] {
  if (update.sessionUpdate === 'usage_update') return mapVibeSessionUpdate(update);
  if (update.sessionUpdate === 'tool_call') {
    const kind = update.kind;
    const rawInput = update.rawInput;
    const nativeTitle = typeof update.title === 'string'
      // Replaying the saved ACP notification has no session MCP configuration.
      // Match built-in Nimbalyst and common workspace MCP server prefixes.
      ? normalizeAntigravityToolName(update.title, REPLAY_MCP_SERVERS, rawInput, update.name)
      : update.title;
    const fallback = kind === 'edit' || kind === 'read' || kind === 'execute' ? toolNames[kind] : nativeTitle;
    const title = nativeTitle !== update.title || Object.values(nativeTools).includes(String(nativeTitle))
      || String(nativeTitle).startsWith('mcp__') ? nativeTitle : fallback;
    return mapGrokAcpSessionUpdate({
      ...update,
      title,
      rawInput: rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? normalizeAntigravityToolInput(rawInput as Record<string, unknown>)
        : rawInput,
    }, workspacePath);
  }
  return mapGrokAcpSessionUpdate(update, workspacePath);
}
