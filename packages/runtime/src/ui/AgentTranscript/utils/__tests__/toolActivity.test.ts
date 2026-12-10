// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { describeToolActivity, findToolActivityTarget, isBookkeepingTool, partitionToolActivity, summarizeToolActivity } from '../toolActivity';

const entry = (toolName: string, status = 'completed', extra = {}) => ({
  message: { toolCall: { toolName, status }, ...extra }, isExpanded: false,
});

describe('tool activity disclosure', () => {
  it('names an MCP tool readably and previews what it was asked rather than what it printed', () => {
    const input = entry('mcp__context-mode__ctx_execute');
    Object.assign(input.message.toolCall!, { toolDisplayName: 'mcp__context-mode__ctx_execute', arguments: { language: 'shell', code: 'df -h /\n du -sh ~/builds' }, result: 'total 32 drwxrwxr-x 3 hacker' });
    expect(describeToolActivity([input])).toMatchObject({ title: 'Ctx execute', preview: 'df -h / du -sh ~/builds' });
  });

  it('leaves session bookkeeping out of a group title', () => {
    const command = entry('Bash');
    Object.assign(command.message.toolCall!, { arguments: { command: 'df -h /' } });
    expect(describeToolActivity([entry('mcp__nimbalyst__update_session_meta'), command]).title).toBe('Run command');
  });

  it('leads a command with the agent\'s own description and keeps the command beside it', () => {
    const tests = entry('Bash');
    Object.assign(tests.message.toolCall!, { arguments: { command: 'cd /work/repo && go test ./internal/backlog/...', description: 'Run backlog server tests' } });
    expect(describeToolActivity([tests])).toMatchObject({ title: 'Run backlog server tests', target: 'go test ./internal/backlog/...' });

    const format = entry('Bash');
    Object.assign(format.message.toolCall!, { arguments: { command: 'gofmt -l .', description: 'List unformatted Go files' } });
    const bare = entry('Bash');
    Object.assign(bare.message.toolCall!, { arguments: { command: 'git status' } });
    expect(describeToolActivity([tests, format, bare])).toMatchObject({ title: 'Ran 3 commands', preview: 'Run backlog server tests · List unformatted Go files · git status' });

    const essay = entry('Bash');
    Object.assign(essay.message.toolCall!, { arguments: { command: 'make', description: 'Build everything.\nThen run the checks.' } });
    expect(describeToolActivity([essay])).toMatchObject({ title: 'Run command', target: 'make' });
  });

  it('describes the real action and target without replacing the original evidence', () => {
    const input = entry('mcp__nimbalyst__session_send_prompt');
    Object.assign(input.message.toolCall!, { arguments: { sessionName: 'PR stack feedback fixes', prompt: 'Review the callback extension and confirm ownership.' } });
    expect(describeToolActivity([input])).toMatchObject({ title: 'Send prompt', target: 'PR stack feedback fixes', preview: 'Review the callback extension and confirm ownership.' });
    expect(input.message.toolCall).toHaveProperty('arguments.prompt', 'Review the callback extension and confirm ownership.');
  });
  it('describes a mixed batch and bounds previews without serializing arbitrary arguments', () => {
    const read = entry('Read');
    Object.assign(read.message.toolCall!, { arguments: { file_path: '/project/toolActivity.ts' } });
    const search = entry('Grep');
    Object.assign(search.message.toolCall!, { arguments: { pattern: 'groupToolActivity' } });
    expect(describeToolActivity([read, read, read, search]).title).toBe('Read 3 files and searched');
    const command = entry('Bash');
    Object.assign(command.message.toolCall!, { arguments: { command: 'ls' } });
    expect(describeToolActivity([command, read, search]).title).toBe('Ran 1 command, read 1 file and searched');
    const unknown = entry('future_tool');
    Object.assign(unknown.message.toolCall!, { arguments: { secret: 'do not copy arbitrary inputs' }, result: 'A'.repeat(10000) });
    const result = describeToolActivity([unknown]);
    expect(result.preview.length).toBeLessThanOrEqual(181);
    expect(result.preview).not.toContain('do not copy');
  });
  it('keeps questions, permissions and commit proposals outside collapsed activity in original order', () => {
    const entries = [entry('Read'), entry('Bash'), entry('mcp__nimbalyst-mcp__AskUserQuestion', 'running'), entry('ToolPermission', 'running'), entry('Write'), entry('developer_git_commit_proposal', 'running')];
    const groups = partitionToolActivity(entries);
    expect(groups.map(g => [g.kind, g.entries.map(e => e.message.toolCall?.toolName)])).toEqual([
      ['activity', ['Read', 'Bash']], ['interactive', ['mcp__nimbalyst-mcp__AskUserQuestion']],
      ['interactive', ['ToolPermission']], ['activity', ['Write']], ['interactive', ['developer_git_commit_proposal']],
    ]);
    expect(groups.flatMap(g => g.entries)).toEqual(entries);
  });
  it('never collapses an unrecognised interactive payload or a navigated tool', () => {
    expect(partitionToolActivity([entry('future-prompt', 'running', { interactivePrompt: {} })])[0].kind).toBe('interactive');
    expect(summarizeToolActivity([{ ...entry('Read'), isExpanded: true }], false).open).toBe(true);
  });
  it('reveals tools through their owning virtual row without moving ordinary message targets', () => {
    const entry = { index: 3, message: { toolCall: { providerToolCallId: 'call-3' } } };
    const rows = [{ toolEntries: null }, { toolEntries: [entry] }, { toolEntries: null }, { toolEntries: null }];
    expect(findToolActivityTarget(rows, 3)).toEqual({ owner: 1, entry });
    expect(findToolActivityTarget(rows, 0, 'call-3')).toEqual({ owner: 1, entry });
    expect(findToolActivityTarget(rows, 2)).toBeUndefined();
  });
  it('opens failures and distinguishes live work from interrupted history', () => {
    expect(summarizeToolActivity([entry('Bash', 'error')], false)).toMatchObject({ state: 'error', open: true });
    expect(summarizeToolActivity([entry('Read', 'running')], true)).toMatchObject({ state: 'running', open: true });
    expect(summarizeToolActivity([entry('Read', 'running')], false)).toMatchObject({ state: 'stopped', open: false });
    expect(summarizeToolActivity([entry('Read')], false)).toMatchObject({ state: 'completed', open: false });
  });

  it('reads Codex, Vibe and Gemini tool calls the same way as Claude ones', () => {
    const codex = entry('command_execution');
    Object.assign(codex.message.toolCall!, { arguments: { command: "/bin/bash -lc 'cd /work/repo && git status --short'" } });
    expect(describeToolActivity([codex])).toMatchObject({ title: 'Run command', target: 'git status --short' });

    const vibeShell = entry('bash: cd /work/repo && git log -3');
    Object.assign(vibeShell.message.toolCall!, { arguments: { command: 'cd /work/repo && git log -3' } });
    const vibeRead = entry('Reading .awm/plan.md');
    Object.assign(vibeRead.message.toolCall!, { arguments: { filePath: '/home/me/work/repo/.awm/plan.md' } });
    expect(describeToolActivity([vibeShell])).toMatchObject({ title: 'Run command', target: 'git log -3' });
    expect(describeToolActivity([vibeRead])).toMatchObject({ title: 'Read file', target: '…/repo/.awm/plan.md' });
    expect(describeToolActivity([vibeShell, vibeRead]).title).toBe('Ran 1 command and read 1 file');

    const vibeScript = entry('mcp_context_mode.ctx_execute');
    Object.assign(vibeScript.message.toolCall!, { arguments: { language: 'shell', code: 'cd /work/repo && rg -n Service' } });
    expect(describeToolActivity([vibeScript])).toMatchObject({ title: 'Ctx execute', preview: 'rg -n Service' });

    const vibeMcp = entry('mcp_nimbalyst_backlog.backlog_get');
    const gemini = entry('mcp__nimbalyst-backlog__backlog_get');
    expect(describeToolActivity([vibeMcp]).title).toBe('Backlog get');
    expect(describeToolActivity([gemini]).title).toBe('Backlog get');
  });

  it('treats Vibe plan updates and tool loading as bookkeeping', () => {
    expect(isBookkeepingTool('Writing 5 todos')).toBe(true);
    expect(isBookkeepingTool('Searching for relevant tools')).toBe(true);
    expect(isBookkeepingTool('mcp_nimbalyst.update_session_summary')).toBe(true);
    expect(isBookkeepingTool('Writing src/app.ts')).toBe(false);
  });
});
