// @vitest-environment node
/**
 * Gemini runs its tools inside Nimbalyst, so the project's Claude-format hooks
 * are run here: PreToolUse around run_command / write_file / read_file, and
 * Stop at the end of a turn (one continuation when a Stop hook blocks).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSessionStoreFixture } from '../../../adapters/__tests__/sessionStoreFixture';
import { GeminiAntigravityProvider } from '../GeminiAntigravityProvider';
import { AntigravityServerManager } from '../geminiAntigravity/AntigravityServerManager';
import {
  claudeToolCall,
  postToolUseContext,
  preToolUseDenial,
  projectInstructions,
  runProjectHooks,
  stopHookReasons,
  userPromptSubmit,
  withHookContext,
  workspaceSkillIndex,
} from '../geminiAntigravity/projectHooks';
import { McpConfigService } from '../../services/McpConfigService';
import type { StreamChunk } from '../../types';

registerSessionStoreFixture();

const GUARD = `
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  const command = event.tool_input.command ?? '';
  if (event.tool_name === 'Bash' && command.includes('push')) {
    process.stderr.write('pushing is not allowed');
    process.exit(2);
  }
  if (event.tool_name === 'Write' && event.session_id === 'reviewer') {
    console.log(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'read-only role: ' + event.tool_input.file_path } }));
  }
});`;

const STOP = `
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  const rows = fs.readFileSync(event.transcript_path, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const asked = rows[0].message.content.includes('awm_report');
  if (asked && !event.last_assistant_message.includes('awm-report') && !event.stop_hook_active) {
    console.log(JSON.stringify({ decision: 'block', reason: 'AWM: report this turn now.' }));
  }
});`;

describe('Gemini project hooks', () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'gemini-hooks-'));
    mkdirSync(join(workspace, '.claude'));
    writeFileSync(join(workspace, 'guard.js'), GUARD);
    writeFileSync(join(workspace, 'stop.js'), STOP);
    const run = (script: string) => `"${process.execPath}" "$CLAUDE_PROJECT_DIR/${script}"`;
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      PreToolUse: [
        { matcher: 'Edit|Write|Bash|Read', hooks: [{ type: 'command', command: run('guard.js'), timeout: 10 }] },
        { matcher: 'Agent', hooks: [{ type: 'command', command: 'exit 2' }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: run('stop.js'), timeout: 10 }] }],
    } }));
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
    GeminiAntigravityProvider.setToolExecutor(null);
  });

  it('maps Gemini tools to their Claude Code names and absolute paths', () => {
    expect(claudeToolCall('run_command', { command: 'ls' }, '/ws')).toEqual({ tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(claudeToolCall('write_file', { path: 'a.ts', content: 'x' }, '/ws'))
      .toEqual({ tool_name: 'Write', tool_input: { file_path: '/ws/a.ts', content: 'x' } });
    expect(claudeToolCall('read_file', { path: '/abs/b.ts' }, '/ws')).toEqual({ tool_name: 'Read', tool_input: { file_path: '/abs/b.ts' } });
    expect(claudeToolCall('list_files', {}, '/ws')).toEqual({ tool_name: 'Glob', tool_input: { path: '/ws' } });
    expect(claudeToolCall('search_files', { query: 'x', path: 'src' }, '/ws'))
      .toEqual({ tool_name: 'Grep', tool_input: { query: 'x', path: '/ws/src' } });
    expect(claudeToolCall('mcp__nimbalyst-awm__awm_report', { turnId: 't' }, '/ws'))
      .toEqual({ tool_name: 'mcp__nimbalyst-awm__awm_report', tool_input: { turnId: 't' } });
    expect(claudeToolCall('unknown_tool', {}, '/ws')).toBeNull();
  });

  it('runs SessionStart, UserPromptSubmit and PostToolUse hooks like Claude Code', async () => {
    const echo = (text: string) => `echo '${JSON.stringify({ hookSpecificOutput: { additionalContext: text } })}'`;
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo setup ok' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `grep -q forbidden && { echo no >&2; exit 2; } || ${echo('prompt seen')}` }] }],
      PostToolUse: [{ matcher: 'mcp__.*awm_report', hooks: [{ type: 'command', command: echo('report recorded') }] }],
      PostToolUseFailure: [{ matcher: 'Write', hooks: [{ type: 'command', command: echo('retry once') }] }],
    } }));
    expect((await runProjectHooks(workspace, 'SessionStart', { session_id: 's' })).context).toEqual(['setup ok']);
    expect(await userPromptSubmit('s', workspace, 'hello')).toMatchObject({ block: null, context: ['prompt seen'] });
    expect((await userPromptSubmit('s', workspace, 'a forbidden ask')).block).toBe('no');
    expect(await postToolUseContext('s', workspace, 'mcp__nimbalyst-awm__awm_report', {}, 'ok', false)).toEqual(['report recorded']);
    expect(await postToolUseContext('s', workspace, 'read_file', { path: 'a' }, 'ok', false)).toEqual([]);
    expect(await postToolUseContext('s', workspace, 'write_file', { path: 'a' }, 'Error: x', true)).toEqual(['retry once']);
    expect(withHookContext('ask', ['a', 'b'])).toBe('a\n\nb\n\nask');
  });

  it('puts the turn tool calls in the Stop transcript', async () => {
    const seen = join(workspace, 'transcript.jsonl');
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      Stop: [{ hooks: [{ type: 'command', command: `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').copyFileSync(JSON.parse(s).transcript_path,'${seen}'))"` }] }],
    } }));
    await stopHookReasons('s', workspace, 'ask', 'Done.', [{ id: 'c1', name: 'mcp__nimbalyst-awm__awm_report', input: { turnId: 't' } }]);
    const rows = readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows.map((r) => r.type)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(rows[1].message.content[0]).toMatchObject({ type: 'tool_use', id: 'c1', name: 'mcp__nimbalyst-awm__awm_report' });
    expect(rows[2].message.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', is_error: false });
  });

  it('gives Gemini the session MCP tools, runs them through the bridge and their hooks', async () => {
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo started' }] }],
      PreToolUse: [{ matcher: 'mcp__gopls__.*', hooks: [{ type: 'command', command: 'echo not for this role >&2; exit 2' }] }],
    } }));
    const servers = { 'context-mode': { command: 'ctx' }, gopls: { command: 'gopls' } };
    const loader = vi.fn(async () => ({}));
    const bridge = {
      // Always-load here so the model can call them straight away; deferral has its own test.
      tools: vi.fn(async () => [
        { type: 'function' as const, function: { name: 'mcp__context-mode__ctx_search' }, alwaysLoad: true },
        { type: 'function' as const, function: { name: 'mcp__gopls__go_search' }, alwaysLoad: true },
        { type: 'function' as const, function: { name: 'mcp__nimbalyst__read_file' }, alwaysLoad: true },
      ]),
      call: vi.fn(async () => ({ text: 'found it', isError: false })),
    };
    GeminiAntigravityProvider.configureMcp(bridge, loader);
    const getServers = vi.spyOn(McpConfigService.prototype, 'getMcpServersConfig').mockResolvedValue(servers);
    const getModelResponse = vi.spyOn(AntigravityServerManager.prototype, 'getModelResponse')
      .mockResolvedValueOnce(JSON.stringify({ tool_call: { name: 'mcp__context-mode__ctx_search', arguments: { q: 'x' } } }))
      .mockResolvedValueOnce(JSON.stringify({ tool_call: { name: 'mcp__gopls__go_search', arguments: {} } }))
      .mockResolvedValueOnce('Done.');
    const provider = new GeminiAntigravityProvider();
    await provider.initialize({});
    const chunks: StreamChunk[] = [];
    for await (const chunk of provider.sendMessage('look', undefined, 'mcp-session', undefined, workspace, undefined,
      [{ type: 'function', function: { name: 'read_file' } }] as never)) chunks.push(chunk);
    provider.destroy();
    GeminiAntigravityProvider.configureMcp(null, null);

    expect(getServers).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'mcp-session', workspacePath: workspace }));
    expect(bridge.tools).toHaveBeenCalledWith('mcp-session', servers, workspace);
    // The host's read_file wins over an MCP tool with the same bare name.
    const prompt = JSON.stringify(getModelResponse.mock.calls[0]);
    expect(prompt).toContain('mcp__context-mode__ctx_search');
    expect(prompt).not.toContain('mcp__nimbalyst__read_file');
    expect(prompt).toContain('started');
    expect(bridge.call).toHaveBeenCalledTimes(1);
    expect(bridge.call).toHaveBeenCalledWith('mcp-session', 'mcp__context-mode__ctx_search', { q: 'x' });
    const results = chunks.filter((c) => c.type === 'tool_call' && c.toolCall?.result !== undefined).map((c) => String(c.toolCall?.result));
    expect(results[0]).toContain('found it');
    expect(results[1]).toContain('a project hook blocked mcp__gopls__go_search: not for this role');
  });

  it('defers MCP tools that are not always-load until tool_search loads them, for the whole session', async () => {
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));
    const bridge = {
      tools: vi.fn(async () => [
        { type: 'function' as const, function: { name: 'mcp__nimbalyst__update_session_meta' }, alwaysLoad: true },
        { type: 'function' as const, function: { name: 'mcp__nimbalyst-backlog__backlog_get', description: 'Read one backlog item' } },
      ]),
      call: vi.fn(async () => ({ text: 'AIF-1', isError: false })),
    };
    GeminiAntigravityProvider.configureMcp(bridge, vi.fn(async () => ({})));
    vi.spyOn(McpConfigService.prototype, 'getMcpServersConfig').mockResolvedValue({ 'nimbalyst-backlog': {} });
    const getModelResponse = vi.spyOn(AntigravityServerManager.prototype, 'getModelResponse')
      .mockResolvedValueOnce(JSON.stringify({ tool_call: { name: 'mcp__nimbalyst-backlog__backlog_get', arguments: {} } }))
      .mockResolvedValueOnce(JSON.stringify({ tool_call: { name: 'tool_search', arguments: { query: 'select:backlog_get' } } }))
      .mockResolvedValueOnce(JSON.stringify({ tool_call: { name: 'mcp__nimbalyst-backlog__backlog_get', arguments: { id: 1 } } }))
      .mockResolvedValueOnce('Got it.')
      .mockResolvedValueOnce('Next turn.');
    const provider = new GeminiAntigravityProvider();
    await provider.initialize({});
    for await (const _ of provider.sendMessage('find AIF-1', undefined, 'defer-session', undefined, workspace)) { /* drain */ }
    for await (const _ of provider.sendMessage('again', undefined, 'defer-session', undefined, workspace)) { /* drain */ }
    provider.destroy();
    GeminiAntigravityProvider.configureMcp(null, null);

    const prompts = getModelResponse.mock.calls.map((call: unknown[]) => String(call[0]));
    // Only its name, in tool_search's list, until loaded; the call before loading is refused.
    expect(prompts[0]).toContain('mcp__nimbalyst__update_session_meta');
    expect(prompts[0]).toContain('"name": "mcp__nimbalyst__update_session_meta"');
    expect(prompts[0]).not.toContain('"name": "mcp__nimbalyst-backlog__backlog_get"');
    expect(prompts[0]).toContain('Deferred tools:\\nmcp__nimbalyst-backlog__backlog_get');
    expect(bridge.call).toHaveBeenCalledTimes(1);
    expect(bridge.call).toHaveBeenCalledWith('defer-session', 'mcp__nimbalyst-backlog__backlog_get', { id: 1 });
    // Loaded tools stay in the prompt on the next turn, and tool_search goes once nothing is deferred.
    expect(prompts[4]).toContain('Read one backlog item');
    expect(prompts[4]).not.toContain('Load deferred tools');
  });

  it('denies by exit code 2 or a deny decision, and lets other calls run', async () => {
    expect(await preToolUseDenial('s', workspace, 'run_command', { command: 'git push' })).toBe('pushing is not allowed');
    expect(await preToolUseDenial('s', workspace, 'run_command', { command: 'git status' })).toBeNull();
    expect(await preToolUseDenial('reviewer', workspace, 'write_file', { path: 'a.ts', content: '' }))
      .toBe(`read-only role: ${join(workspace, 'a.ts')}`);
    expect(await preToolUseDenial('s', workspace, 'unknown_tool', {})).toBeNull();
    expect(await preToolUseDenial('s', join(workspace, 'missing'), 'run_command', { command: 'git push' })).toBeNull();
  });

  it('returns a Stop hook block reason from the turn transcript', async () => {
    expect(await stopHookReasons('s', workspace, 'call the awm_report tool', 'Done.')).toEqual(['AWM: report this turn now.']);
    expect(await stopHookReasons('s', workspace, 'call the awm_report tool', '```awm-report\n{}\n```')).toEqual([]);
    expect(await stopHookReasons('s', workspace, 'hello', 'Done.')).toEqual([]);
  });

  it('blocks a denied write before it runs and continues the turn once on a Stop block', async () => {
    const getModelResponse = vi.spyOn(AntigravityServerManager.prototype, 'getModelResponse')
      .mockResolvedValueOnce(JSON.stringify({ tool_call: { name: 'write_file', arguments: { path: 'a.ts', content: 'x' } } }))
      .mockResolvedValueOnce('Done.')
      .mockResolvedValueOnce('Reported.');
    const executor = vi.fn(async () => ({ text: 'Wrote a.ts.' }));
    GeminiAntigravityProvider.setToolExecutor(executor);
    const provider = new GeminiAntigravityProvider();
    await provider.initialize({});
    const chunks: StreamChunk[] = [];
    for await (const chunk of provider.sendMessage(
      'When you finish, call the awm_report tool', undefined, 'reviewer', undefined, workspace, undefined,
      [{ type: 'function', function: { name: 'write_file' } }] as never,
    )) chunks.push(chunk);
    provider.destroy();

    expect(executor).not.toHaveBeenCalled();
    const result = chunks.find((c) => c.type === 'tool_call' && c.toolCall?.result !== undefined);
    expect(String(result?.toolCall?.result)).toContain('a project hook blocked write_file: read-only role');
    expect(getModelResponse).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(getModelResponse.mock.calls[2])).toContain('AWM: report this turn now.');
    expect(chunks.filter((c) => c.type === 'complete').map((c) => c.content)).toEqual(['Reported.']);
  });
});

describe('workspace skill index (Gemini and Antigravity CLI)', () => {
  it('lists each skill once, as the other CLIs read them', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'skills-'));
    try {
      for (const [folder, name, body] of [
        ['.agents/skills', 'deliver', '---\nname: deliver\ndescription: "The delivery procedure."\n---\n# Deliver'],
        ['.claude/skills', 'deliver', '---\nname: deliver\ndescription: duplicate\n---\n'],
        ['.claude/skills', 'pr-review', '---\ndescription: Review a PR.\n---\n'],
      ]) {
        mkdirSync(join(ws, folder, name), { recursive: true });
        writeFileSync(join(ws, folder, name, 'SKILL.md'), body);
      }
      const index = await workspaceSkillIndex(ws);
      expect(index).toContain('- deliver: The delivery procedure. (.agents/skills/deliver/SKILL.md)');
      expect(index).toContain('- pr-review: Review a PR. (.claude/skills/pr-review/SKILL.md)');
      expect(index).not.toContain('duplicate');
      expect(await workspaceSkillIndex(join(ws, 'none'))).toBeNull();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('default instructions (Gemini)', () => {
  it('reads ~/.gemini/GEMINI.md and the workspace AGENTS.md, as the CLIs load them', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'instructions-ws-'));
    const home = mkdtempSync(join(tmpdir(), 'instructions-home-'));
    try {
      expect(await projectInstructions(ws, home)).toBeNull();
      writeFileSync(join(ws, 'AGENTS.md'), '# Repository rules\n\nUse ctx_execute for large output.\n');
      expect(await projectInstructions(ws, home)).toBe(
        `# Project instructions (AGENTS.md in ${ws})\n\n# Repository rules\n\nUse ctx_execute for large output.`,
      );
      mkdirSync(join(home, '.gemini'));
      writeFileSync(join(home, '.gemini', 'GEMINI.md'), 'Answer first.');
      const both = await projectInstructions(ws, home);
      expect(both?.startsWith('# User instructions (~/.gemini/GEMINI.md)\n\nAnswer first.')).toBe(true);
      expect(both).toContain('Use ctx_execute for large output.');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
