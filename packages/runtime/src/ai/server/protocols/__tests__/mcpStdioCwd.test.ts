import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { CodexACPProtocol } from '../CodexACPProtocol';
import { CopilotACPProtocol } from '../CopilotACPProtocol';
import { convertGrokMcpServers } from '../GrokACPProtocol';
import { OpenCodeSDKProtocol } from '../OpenCodeSDKProtocol';
import { launchInDirectory, stdioServerCwd } from '../mcpStdioCwd';

describe('stdio MCP server cwd', () => {
  it('defaults to the session workspace and keeps an explicit cwd', () => {
    expect(stdioServerCwd({ command: 'x' }, '/ws')).toBe('/ws');
    expect(stdioServerCwd({ command: 'x', cwd: '/pinned' }, '/ws')).toBe('/pinned');
    expect(stdioServerCwd({ command: 'x' })).toBeUndefined();
  });

  it('leaves the launch alone without a cwd or on Windows', () => {
    expect(launchInDirectory('gopls', ['mcp'], undefined)).toEqual({ command: 'gopls', args: ['mcp'] });
    expect(launchInDirectory('gopls', ['mcp'], 'C:\\ws', 'win32')).toEqual({ command: 'gopls', args: ['mcp'] });
  });

  it.skipIf(process.platform === 'win32')('runs a workspace-relative command from the workspace', () => {
    // The AWM failure: `python3 scripts/x.py` from an agent whose cwd is `/`.
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-cwd-')));
    try {
      fs.mkdirSync(path.join(workspace, 'scripts'));
      fs.writeFileSync(path.join(workspace, 'scripts', 'where.sh'), 'pwd; printf "%s|" "$@"\n');
      const launch = launchInDirectory('sh', ['scripts/where.sh', 'a b', '$HOME'], workspace);
      const output = execFileSync(launch.command, launch.args, { cwd: '/', encoding: 'utf8' });
      expect(output).toBe(`${workspace}\na b|$HOME|`);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('wraps ACP stdio servers for Vibe, Antigravity and Grok', () => {
    const [stdio, remote] = convertGrokMcpServers({
      'context-mode': { command: 'python3', args: ['scripts/context_mode_mcp.py'] },
      remote: { type: 'http', url: 'http://127.0.0.1:1/mcp' } as any,
    }, true, '/worktree');
    expect(stdio).toEqual({
      name: 'context-mode',
      command: '/bin/sh',
      args: ['-c', 'cd -- "$0" && exec "$@"', '/worktree', 'python3', 'scripts/context_mode_mcp.py'],
      env: [],
    });
    expect(remote).not.toHaveProperty('command');
  });

  it.skipIf(process.platform === 'win32')('wraps stdio servers for Codex ACP, Copilot and OpenCode', () => {
    const wrapped = launchInDirectory('gopls', ['mcp'], '/worktree');
    const servers = { gopls: { command: 'gopls', args: ['mcp'] } };
    const codex = Object.create(CodexACPProtocol.prototype) as any;
    expect(codex.convertMcpServers(servers, '/worktree')[0]).toMatchObject(wrapped);
    const copilot = Object.create(CopilotACPProtocol.prototype) as any;
    expect(copilot.formatMcpServers(servers, '/worktree')[0]).toMatchObject({ type: 'stdio', ...wrapped });
    const openCode = Object.create(OpenCodeSDKProtocol.prototype) as any;
    expect(openCode.toOpenCodeMcpConfig(servers.gopls, '/worktree'))
      .toEqual({ type: 'local', command: [wrapped.command, ...wrapped.args] });
  });
});
