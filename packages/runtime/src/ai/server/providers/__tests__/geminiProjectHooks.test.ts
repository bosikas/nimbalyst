// @vitest-environment node
/**
 * Gemini runs its tools inside Nimbalyst, so the project's Claude-format hooks
 * are run here: PreToolUse around run_command / write_file / read_file, and
 * Stop at the end of a turn (one continuation when a Stop hook blocks).
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSessionStoreFixture } from '../../../adapters/__tests__/sessionStoreFixture';
import { GeminiAntigravityProvider } from '../GeminiAntigravityProvider';
import { AntigravityServerManager } from '../geminiAntigravity/AntigravityServerManager';
import { claudeToolCall, preToolUseDenial, stopHookReasons } from '../geminiAntigravity/projectHooks';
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
    expect(claudeToolCall('list_files', {}, '/ws')).toBeNull();
  });

  it('denies by exit code 2 or a deny decision, and lets other calls run', async () => {
    expect(await preToolUseDenial('s', workspace, 'run_command', { command: 'git push' })).toBe('pushing is not allowed');
    expect(await preToolUseDenial('s', workspace, 'run_command', { command: 'git status' })).toBeNull();
    expect(await preToolUseDenial('reviewer', workspace, 'write_file', { path: 'a.ts', content: '' }))
      .toBe(`read-only role: ${join(workspace, 'a.ts')}`);
    expect(await preToolUseDenial('s', workspace, 'list_files', {})).toBeNull();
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
