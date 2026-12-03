/**
 * Where a stdio MCP server starts.
 *
 * Workspace `.mcp.json` commands are relative to the workspace
 * (`python3 scripts/x.py`, `gopls mcp`), and the CLIs start them there. Agent
 * processes Nimbalyst keeps alive serve sessions in many worktrees, so their
 * own cwd is not the session's workspace (a desktop launch gives `/`).
 * Every stdio server without an explicit `cwd` therefore starts in the
 * session's workspace.
 */

export function stdioServerCwd(config: Record<string, unknown>, workspacePath?: string): string | undefined {
  if (typeof config.cwd === 'string' && config.cwd) return config.cwd;
  return workspacePath || undefined;
}

/**
 * The launch for a transport with no cwd field (ACP's `McpServerStdio`,
 * OpenCode's local server): on POSIX `sh` changes into `cwd` and execs the
 * server, so PATH lookup, env and stdio stay as they were.
 */
export function launchInDirectory(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (!cwd || platform === 'win32') return { command, args: [...args] };
  return { command: '/bin/sh', args: ['-c', 'cd -- "$0" && exec "$@"', cwd, command, ...args] };
}
