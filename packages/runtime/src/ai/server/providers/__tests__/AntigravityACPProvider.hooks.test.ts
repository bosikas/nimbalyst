// @vitest-environment node
/**
 * Nimbalyst runs the workspace's .claude/settings.json hooks around agy:
 * PreToolUse on each permission request
 * (before any trust shortcut) and PostToolUse once a call has its result.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { AntigravityACPProvider } from '../AntigravityACPProvider';
import type { TurnToolCall } from '../antigravityProjectHooks';

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'agy-hooks-'));
  mkdirSync(join(workspace, '.claude'));
  writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'echo read-only role >&2; exit 2' }] }],
    PostToolUse: [{ matcher: 'mcp__.*awm_report', hooks: [{ type: 'command', command: `cat > "$CLAUDE_PROJECT_DIR/post.json"` }] }],
  } }));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  vi.restoreAllMocks();
  BaseAgentProvider.setTrustChecker(null as never);
});

class TestProvider extends AntigravityACPProvider {
  permission(toolName: string) {
    return this.handleProtocolPermissionRequest({
      toolName, toolInput: { file_path: 'a.ts' }, workspacePath: workspace, nimbalystSessionId: 's', requestId: 'r',
    } as never);
  }
  record(calls: Map<string, TurnToolCall>, raw: unknown) {
    return (this as unknown as { recordHookToolCall: (...a: unknown[]) => Promise<void> })
      .recordHookToolCall(calls, 's', workspace, raw);
  }
}

it('denies a tool a project PreToolUse hook blocks, even in an allow-all workspace', async () => {
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }) as never);
  const provider = new TestProvider();
  vi.spyOn(provider as unknown as { logAgentMessageBestEffort: () => Promise<void> }, 'logAgentMessageBestEffort')
    .mockResolvedValue(undefined);
  expect(await provider.permission('Write')).toEqual({ decision: 'deny', scope: 'once' });
  expect(await provider.permission('Read')).toEqual({ decision: 'allow', scope: 'once' });
});

it('returns the native hook denial reason and checks a cleared call once at its approval', async () => {
  writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [
    { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'echo read-only role >&2; exit 2' }] },
    { matcher: 'Read', hooks: [{ type: 'command', command: `echo run >> "$CLAUDE_PROJECT_DIR/runs.txt"` }] },
  ] } }));
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }) as never);
  const provider = new TestProvider();
  const native = (toolName: string) => (provider as unknown as {
    projectPreToolUseDenial: (r: unknown) => Promise<string | null>;
  }).projectPreToolUseDenial({ nimbalystSessionId: 's', workspacePath: workspace, toolName, toolInput: { file_path: 'a.ts' } });
  const runs = () => readFileSync(join(workspace, 'runs.txt'), 'utf8').trim().split('\n').length;

  expect(await native('Write')).toBe('read-only role');
  expect(await native('Read')).toBeNull();
  expect(await provider.permission('Read')).toEqual({ decision: 'allow', scope: 'once' });
  expect(runs()).toBe(1);
  expect(await provider.permission('Read')).toEqual({ decision: 'allow', scope: 'once' });
  expect(runs()).toBe(2);
});

it('runs PostToolUse once per call when its result arrives, under the tool name the CLI reports', async () => {
  const provider = new TestProvider();
  const calls = new Map<string, TurnToolCall>();
  await provider.record(calls, { id: 'c1', name: 'mcp__nimbalyst-awm__awm_report', arguments: { turnId: 't' } });
  expect(() => readFileSync(join(workspace, 'post.json'))).toThrow();
  await provider.record(calls, { id: 'c1', result: 'ok' });
  const payload = JSON.parse(readFileSync(join(workspace, 'post.json'), 'utf8'));
  expect(payload).toMatchObject({ hook_event_name: 'PostToolUse', session_id: 's',
    tool_name: 'mcp__nimbalyst-awm__awm_report', tool_input: { turnId: 't' }, tool_response: 'ok' });
  rmSync(join(workspace, 'post.json'));
  await provider.record(calls, { id: 'c1', result: 'ok' });
  expect(() => readFileSync(join(workspace, 'post.json'))).toThrow();
  expect([...calls.values()]).toEqual([{ id: 'c1', name: 'mcp__nimbalyst-awm__awm_report', input: { turnId: 't' }, isError: undefined }]);
});
