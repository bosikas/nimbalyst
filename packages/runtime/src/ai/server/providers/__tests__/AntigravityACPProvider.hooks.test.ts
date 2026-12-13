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
import { AntigravityACPProtocol } from '../../protocols/AntigravityACPProtocol';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';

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

it('never injects workspaceSkillIndex into user prompts and routes SessionStart hook context out-of-band', async () => {
  mkdirSync(join(workspace, '.agents', 'skills', 'deliver'), { recursive: true });
  writeFileSync(
    join(workspace, '.agents', 'skills', 'deliver', 'SKILL.md'),
    '---\nname: deliver\ndescription: Delivery runbook.\n---\n# Deliver',
  );
  writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo "worktree bootstrap: ready"' }] }],
    },
  }));
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'bypass-all' }) as never);
  AntigravityACPProvider.configureLoaders({
    mcpConfigLoader: null,
    shellEnvironmentLoader: null,
    enhancedPathLoader: null,
    executablePathLoader: () => '/test/agy',
    skillSelectionLoader: async () => ({
      directories: [join(workspace, '.agents', 'skills', 'deliver')],
      extraDirectories: [],
      excludedNames: [],
      restricted: false,
      names: ['deliver'],
    }),
  });
  vi.spyOn(AISessionsRepository, 'get').mockResolvedValue(null);
  const provider = new AntigravityACPProvider();
  vi.spyOn(provider as unknown as { logAgentMessageBestEffort: () => Promise<void> }, 'logAgentMessageBestEffort')
    .mockResolvedValue(undefined);
  const captured: Array<{ content: string; hookContext: string[] }> = [];
  const pendingHooks = vi.spyOn(AntigravityACPProtocol.prototype, 'setPendingHookContext');
  vi.spyOn(AntigravityACPProtocol.prototype, 'createSession').mockResolvedValue({
    id: 'agy-1', platform: 'antigravity-acp', deliveredMcpServerCount: 0,
  });
  vi.spyOn(AntigravityACPProtocol.prototype, 'sendMessage').mockImplementation(async function* (_session, msg) {
    captured.push({ content: msg.content, hookContext: pendingHooks.mock.calls.at(-1)?.[1] ?? [] });
    yield { type: 'complete', content: '' };
  });

  const chunks = await Array.fromAsync(provider.sendMessage('/deliver fix', { filePath: 'a.ts', content: 'x' } as never, 'sess-1', [], workspace));
  expect(chunks.some(c => c.type === 'complete')).toBe(true);
  expect(captured).toHaveLength(1);
  expect(captured[0].content).toBe('/deliver fix');
  expect(captured[0].content).not.toContain('Skills in this workspace');
  expect(captured[0].hookContext).toEqual(['worktree bootstrap: ready']);
});
