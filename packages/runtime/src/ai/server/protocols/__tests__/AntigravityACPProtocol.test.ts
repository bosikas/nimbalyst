// @vitest-environment node
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_AUTH_MESSAGE, AntigravityACPProtocol,
} from '../AntigravityACPProtocol';
import type { MCPServerConfig, ProtocolEvent } from '../ProtocolInterface';
import { registerSessionStoreFixture } from '../../../adapters/__tests__/sessionStoreFixture';
import { AntigravityACPProvider } from '../../providers/AntigravityACPProvider';
import type { AcpFormElicitationHandler } from '../GrokACPProtocol';
import { prepareAntigravityManagedHome, writeAntigravityApprovalHook } from '../headless/antigravityProfileFiles';
import { readAntigravityClaudeAgents, writeAntigravityClaudeAgents } from '../headless/antigravityClaudeAgents';
import { mapAntigravitySessionUpdate, normalizeAntigravityToolInput, normalizeAntigravityToolName } from '../headless/AntigravityRecordMapper';

const fixture = fileURLToPath(new URL('./fixtures/mockAntigravityAcpAgent.mjs', import.meta.url));
const options = { workspacePath: process.cwd(), mcpServers: {} };
const protocols: AntigravityACPProtocol[] = [];

registerSessionStoreFixture(async id => id === 'with-profile' ? {
  id, provider: 'antigravity-acp', messages: [], createdAt: 0, updatedAt: 0,
  metadata: { instructionSnapshot: { path: '/project/reviewer.md', content: 'Apply the frozen reviewer profile.' } },
} : null);

function createProtocol(apiKey?: string, onFormElicitation?: AcpFormElicitationHandler, ...fixtureArgs: string[]) {
  const permission = vi.fn(async () => ({ decision: 'allow', scope: 'once' } as const));
  const protocol = new AntigravityACPProtocol({
    command: process.execPath, args: [fixture, ...fixtureArgs], onPermissionRequest: permission, onFormElicitation,
  });
  protocol.setApiKey(apiKey);
  protocols.push(protocol);
  return { protocol, permission };
}

afterEach(() => {
  for (const protocol of protocols.splice(0)) protocol.destroy();
  vi.unstubAllEnvs();
});

describe('Google Antigravity CLI ACP', () => {
  it('uses the settings key and negotiates effort choices per model', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'unrelated-shell-key');
    vi.stubEnv('GOOGLE_OAUTH_ACCESS_TOKEN', 'unrelated-shell-token');
    vi.stubEnv('GOOGLE_GEMINI_BASE_URL', 'https://unrelated.example');
    const { protocol } = createProtocol('fixture-key');

    await expect(protocol.discoverModels(options.workspacePath)).resolves.toEqual([
      expect.objectContaining({ id: 'antigravity-acp:default', effortLevels: ['low', 'high'] }),
      expect.objectContaining({ id: 'antigravity-acp:flash', effortLevels: ['low', 'high'] }),
      expect.objectContaining({ id: 'antigravity-acp:pro', effortLevels: ['low', 'xhigh', 'max'] }),
    ]);
  });

  it('uses the cached subscription without authenticating or inheriting shell credentials', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'fixture-key');
    vi.stubEnv('GOOGLE_API_KEY', 'unrelated-key');
    vi.stubEnv('GOOGLE_OAUTH_ACCESS_TOKEN', 'unrelated-token');
    vi.stubEnv('GOOGLE_GEMINI_BASE_URL', 'https://unrelated.example');
    await expect(createProtocol().protocol.discoverModels(options.workspacePath)).resolves.toHaveLength(3);
  });

  it('gives separate remediation for a missing CLI login and a rejected settings key', async () => {
    const { protocol } = createProtocol(undefined, undefined, 'logged-out');
    await expect(protocol.createSession(options)).rejects.toThrow(ANTIGRAVITY_AUTH_MESSAGE);
    await expect(protocol.discoverModels(options.workspacePath)).rejects.toThrow(ANTIGRAVITY_AUTH_MESSAGE);
    await expect(createProtocol('wrong-key').protocol.createSession(options)).rejects.toThrow('Gemini API key');
  });

  it('streams output, asks permission and resumes the native session in a new process', async () => {
    const { protocol } = createProtocol();
    const original = await protocol.createSession(options);
    protocol.destroy();

    const { protocol: restarted, permission } = createProtocol();
    const resumed = await restarted.resumeSession(original.id, {
      ...options, model: 'pro', raw: { effortLevel: 'xhigh' },
    });
    const events = await Array.fromAsync(restarted.sendMessage(resumed, { content: 'continue' }));

    expect(resumed.id).toBe(original.id);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', content: 'loaded pro extra' }),
      expect.objectContaining({ type: 'text', content: 'allow' }),
      expect.objectContaining({ type: 'reasoning', content: 'Thinking' }),
      expect.objectContaining({ type: 'usage', contextFillTokens: 37, contextWindow: 1048576 }),
      expect.objectContaining({ type: 'tool_call', toolCall: expect.objectContaining({
        name: 'Edit', arguments: expect.objectContaining({ file_path: 'fixture.txt' }),
      }) }),
      expect.objectContaining({ usage: expect.objectContaining({ input_tokens: 42, cache_read_input_tokens: 10, total_tokens: 60 }) }),
      expect.objectContaining({ type: 'tool_result', toolResult: expect.objectContaining({
        result: expect.objectContaining({ changes: [{ path: 'fixture.txt', kind: 'update', beforeContent: 'old', afterContent: 'new' }] }),
      }) }),
    ]));
    expect(permission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      toolName: 'Edit', toolInput: expect.objectContaining({ file_path: 'fixture.txt' }),
    }));
    expect(restarted.getSlashCommands()).toEqual(['compact']);
    expect(restarted.getSkillDetails()).toEqual([
      { name: 'antigravity-guide', description: 'Use the built-in guide' },
      { name: 'sample:review', description: 'Review with the sample plugin' },
    ]);
    await expect(restarted.resumeSession('missing', options)).rejects.toThrow('Unknown fixture session');
    await expect(restarted.resumeSession(original.id, { ...options, model: 'antigravity-acp:removed' }))
      .rejects.toThrow('did not offer model "removed"');
  });

  it('passes the native shell command to the host hook and permission handlers', async () => {
    const { protocol, permission } = createProtocol();
    const session = await protocol.createSession(options);
    const events = await Array.fromAsync(protocol.sendMessage(session, { content: 'run fixture shell' }));

    expect(permission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      toolName: 'Bash',
      toolInput: expect.objectContaining({ command: 'printf fixture' }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_call',
      toolCall: expect.objectContaining({
        name: 'Bash',
        arguments: expect.objectContaining({ command: 'printf fixture' }),
      }),
    }));
  });

  it('gives a project hook denial to the model through the native hook and asks approval otherwise', async () => {
    const root = await mkdtemp(join(tmpdir(), 'antigravity-native-hook-'));
    try {
      await writeAntigravityApprovalHook(join(root, 'hooks.json'));
      const hookConfig = JSON.parse(await readFile(join(root, 'hooks.json'), 'utf8'));
      expect(hookConfig['nimbalyst-project-permissions'].PreToolUse[0].hooks[0]).toMatchObject({ timeout: 120 });
      const script = join(root, 'nimbalyst-project-hooks.cjs');
      const run = async (reason: string | null) => {
        const onPreToolUse = vi.fn(async () => reason);
        const permission = vi.fn(async () => ({ decision: 'allow', scope: 'once' } as const));
        const protocol = new AntigravityACPProtocol({
          command: process.execPath, args: [fixture, `native-hook=${script}`], onPermissionRequest: permission, onPreToolUse,
        });
        protocols.push(protocol);
        const session = await protocol.createSession(options);
        const events = await Array.fromAsync(protocol.sendMessage(session, { content: 'run fixture shell' }));
        return { events, onPreToolUse, permission };
      };

      const denied = await run('Context budget: pipe rg through a bounded preview.');
      expect(denied.onPreToolUse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        toolName: 'Bash', toolInput: expect.objectContaining({ command: 'printf fixture' }),
      }));
      expect(denied.permission).not.toHaveBeenCalled();
      expect(JSON.stringify(denied.events)).toContain('denied by pre-tool hook: Context budget: pipe rg through a bounded preview.');
      expect(denied.events).toContainEqual(expect.objectContaining({ type: 'text', content: 'continued after deny' }));

      const allowed = await run(null);
      expect(allowed.onPreToolUse).toHaveBeenCalledOnce();
      expect(allowed.permission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName: 'Bash' }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back to the approval request when the native hook cannot reach the session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'antigravity-native-hook-'));
    try {
      await writeAntigravityApprovalHook(join(root, 'hooks.json'));
      const script = join(root, 'nimbalyst-project-hooks.cjs');
      const input = JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } });
      for (const socket of [undefined, join(root, 'missing.sock')]) {
        const result = spawnSync(process.execPath, [script], {
          input, encoding: 'utf8', env: { ...process.env, NIMBALYST_AGY_HOOK_SOCKET: socket },
        });
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ decision: 'force_ask' });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the same MCP tool name for permission checks and report receipts', async () => {
    const { protocol, permission } = createProtocol();
    const session = await protocol.createSession({
      ...options,
      mcpServers: {
        nimbalyst: { command: 'nimbalyst' },
        nimbalyst_awm: { command: 'nimbalyst-awm' },
      },
    });
    const events = await Array.fromAsync(protocol.sendMessage(session, { content: 'submit fixture report' }));
    const toolName = 'mcp__nimbalyst_awm__awm_report';
    const calls = events.filter(event => event.type === 'tool_call');

    expect(calls.map(event => event.toolCall?.name)).toEqual([toolName, toolName]);
    expect(permission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toolName }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_result', toolResult: expect.objectContaining({ id: 'mcp-1' }),
    }));
  });

  it('preserves the regular CLI store and writes an approval hook for native tools', async () => {
    const root = await mkdtemp(join(tmpdir(), 'antigravity-hook-home-'));
    try {
      const source = join(root, 'native');
      const managed = join(root, 'managed');
      await mkdir(join(source, 'config'), { recursive: true });
      await mkdir(join(source, 'antigravity-cli'));
      await writeFile(join(source, 'config', 'hooks.json'), '{"custom":{"Stop":[]}}');
      const plugin = join(source, 'config', 'plugins', 'custom');
      await mkdir(plugin, { recursive: true });
      await writeFile(join(source, 'config', 'mcp_config.json'), '{}');
      await writeFile(join(plugin, 'plugin.json'), '{}');
      await writeFile(join(plugin, 'mcp_config.json'), '{}');
      const hook = await prepareAntigravityManagedHome(source, managed, true, false, true);

      expect(await realpath(join(managed, 'antigravity-cli'))).toBe(await realpath(join(source, 'antigravity-cli')));
      expect(await readFile(join(source, 'config', 'hooks.json'), 'utf8')).toBe('{"custom":{"Stop":[]}}');
      expect(await readFile(hook!, 'utf8')).toContain('nimbalyst-project-hooks.cjs');
      expect(JSON.parse(await readFile(hook!, 'utf8'))).toMatchObject({ custom: { Stop: [] } });
      await expect(readFile(join(managed, 'config', 'mcp_config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(managed, 'config', 'plugins', 'custom', 'mcp_config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(managed, 'config', 'plugins', 'custom', 'plugin.json'), 'utf8')).resolves.toBe('{}');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('imports Claude profiles while intersecting their tools with the session MCP allowlist', async () => {
    const root = await mkdtemp(join(tmpdir(), 'antigravity-claude-agents-'));
    try {
      const agents = join(root, '.claude', 'agents');
      await mkdir(agents, { recursive: true });
      await writeFile(join(agents, 'reviewer.md'), [
        '---', 'name: reviewer', 'description: Review changes',
        'tools: Bash, Read, mcp__allowed__shape, mcp__filtered__write',
        'disallowedTools: Bash', 'mcpServers: [allowed, filtered, unlisted]', 'skills: [review]',
        '---', 'Check the patch.',
      ].join('\n'));
      const destination = join(root, 'managed');
      const profiles = await readAntigravityClaudeAgents(root, join(root, 'user'));
      await writeAntigravityClaudeAgents(destination, profiles, {
        allowed: { command: 'allowed' },
        unlisted: { command: 'unlisted' },
      }, true, '/managed/hooks.json', async names => names.map(name => `/skills/${name}`));
      const profile = await readFile(join(destination, 'nimbalyst-claude-reviewer.md'), 'utf8');

      expect(profile).toContain('tools: ["read_file","send_message"]');
      expect(profile).toContain('mcpServers: [{"name":"allowed","command":"allowed","enabledTools":["shape"]}]');
      expect(profile).toContain('inheritMcp: false');
      expect(profile).toContain('skills: ["/skills/review"]');
      expect(profile).toContain('hooks: ["/managed/hooks.json",');
      expect(profile).toContain('Check the patch.');
      const launch = (toolCall: Record<string, unknown>) => {
        const result = spawnSync(process.execPath, [
          join(root, 'nimbalyst-agent-hooks', 'check-mcp.cjs'), 'nimbalyst-claude-reviewer',
        ], { input: JSON.stringify({ toolCall }), encoding: 'utf8' });
        expect(result.status).toBe(0);
        return JSON.parse(result.stdout).decision;
      };
      expect(launch({ name: 'call_mcp_tool', args: { ServerName: 'allowed', ToolName: 'shape' } })).toBe('force_ask');
      expect(launch({ name: 'mcp_allowed_shape' })).toBe('force_ask');
      expect(launch({ name: 'mcp_unlisted_shape' })).toBe('deny');
      expect(launch({ name: 'call_mcp_tool', args: { ServerName: 'allowed', ToolName: 'write' } })).toBe('deny');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses the process and saved configuration on follow-up turns', async () => {
    const cwd = tmpdir();
    const launch = vi.fn((_command: string, args: string[], spawnOptions: SpawnOptions) =>
      spawn(process.execPath, [fixture, ...args], spawnOptions));
    const protocol = new AntigravityACPProtocol({ spawnProcess: launch as unknown as typeof spawn });
    protocols.push(protocol);
    const selected = { ...options, workspacePath: cwd, model: 'pro', raw: { effortLevel: 'xhigh' } };
    const original = await protocol.createSession(selected);
    const resumed = await protocol.resumeSession(original.id, selected);
    const events = await Array.fromAsync(protocol.sendMessage(resumed, { content: 'report fixture settings' }));
    expect(events).toContainEqual({ type: 'text', content: 'pro extra: 3 changes' });
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/agy/), ['acp'],
      expect.objectContaining({ cwd: await realpath(cwd) }));
    await protocol.createSession(options);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls[1][2].cwd).toBe(await realpath(options.workspacePath));
  });

  it('forks the persisted native history without loading the source into the new process', async () => {
    const { protocol } = createProtocol(undefined, undefined, 'fork-from-storage');
    const fork = await protocol.forkSession('agy-fixture-session', { ...options, model: 'pro' });
    expect(fork).toMatchObject({ id: 'agy-fixture-fork', appliedModel: 'antigravity-acp:pro' });
    await expect(protocol.forkSession('missing-source', options)).rejects.toThrow('Unknown fork source');
  });

  it('sends native compaction without an instruction block and reports completion', async () => {
    const { protocol } = createProtocol();
    const session = await protocol.createSession({ ...options, systemPrompt: 'Use the saved profile.' });
    const events = await Array.fromAsync(protocol.sendMessage(session, { content: '/compact' }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'complete', metadata: { stopReason: 'end_turn', contextCompacted: true },
    }));
  });

  it('uses the same isolated profile on native resume and leaves the workspace cwd intact', async () => {
    const home = await mkdtemp(join(tmpdir(), 'antigravity-profile-'));
    const launch = vi.fn((_command: string, args: string[], spawnOptions: SpawnOptions) =>
      spawn(process.execPath, [fixture, ...args], spawnOptions));
    const freshProtocol = () => {
      const protocol = new AntigravityACPProtocol({ spawnProcess: launch as unknown as typeof spawn });
      protocols.push(protocol);
      return protocol;
    };
    const workspacePath = await realpath(tmpdir());
    const launchArgs = ['acp', '--gemini-dir', home, '--agent', 'nimbalyst-no-default-instructions'];
    try {
      const original = freshProtocol();
      const selectedSkills = [join(workspacePath, 'skills', 'selected')];
      await original.setIsolatedProfileHome(home, undefined, selectedSkills);
      const file = await readFile(join(home, 'agents', 'nimbalyst-no-default-instructions.md'), 'utf8');
      expect(file).toContain('inheritCustomizations: false');
      expect(file).toContain('rules: []');
      expect(file).toContain('inheritMcp: true');
      expect(file).toContain(`skills: ${JSON.stringify(selectedSkills)}`);
      const session = await original.createSession({ workspacePath });
      original.destroy();

      const restarted = freshProtocol();
      await restarted.setIsolatedProfileHome(home, undefined, selectedSkills);
      await expect(restarted.resumeSession(session.id, { workspacePath })).resolves.toMatchObject({ id: session.id });
      expect(launch.mock.calls.map(([, args, options]) => [args, options.cwd])).toEqual([
        [launchArgs, workspacePath], [launchArgs, workspacePath],
      ]);
      restarted.destroy();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('sends local image bytes and document text with a subscription turn', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'antigravity-attachments-'));
    try {
      const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jYz0AAAAASUVORK5CYII=';
      const image = Buffer.from(imageData, 'base64');
      const note = 'Document fixture';
      const filepath = join(cwd, 'pixel.png');
      const docPath = join(cwd, 'note.txt');
      await Promise.all([writeFile(filepath, image), writeFile(docPath, note)]);
      const { protocol } = createProtocol();
      const session = await protocol.createSession({ workspacePath: cwd });
      const events = await Array.fromAsync(protocol.sendMessage(session, {
        content: 'report fixture attachments',
        attachments: [
          { id: 'image', type: 'image', filename: 'pixel.png', filepath, mimeType: 'image/png', size: image.length, addedAt: 0 },
          { id: 'note', type: 'document', filename: 'note.txt', filepath: docPath, mimeType: 'text/plain', size: note.length, addedAt: 0 },
        ],
      }));
      const content = events.find(({ type }) => type === 'text')?.content;
      expect(JSON.parse(content ?? '{}')).toEqual({ image: 'image/png', imageData, document: '<file name="note.txt">\nDocument fixture\n</file>' });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('delivers the persisted profile as prompt guidance on native resume', async () => {
    class ProfileProvider extends AntigravityACPProvider {
      profilePrompt() {
        return this.buildSessionSystemPrompt(undefined, 'with-profile');
      }
    }
    const provider = new ProfileProvider();
    const { protocol } = createProtocol('fixture-key');
    const original = await protocol.createSession(options);
    protocol.destroy();

    const systemPrompt = await provider.profilePrompt();
    const { protocol: restarted } = createProtocol('fixture-key');
    const resumed = await restarted.resumeSession(original.id, { ...options, systemPrompt });
    const events = await Array.fromAsync(restarted.sendMessage(resumed, { content: 'report fixture guidance' }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text',
      content: expect.stringContaining('Session instruction file: /project/reviewer.md\nApply the frozen reviewer profile.'),
    }));
  });

  it('steers only the active conversation without replacing its response stream', async () => {
    const { protocol } = createProtocol('fixture-key');
    const session = await protocol.createSession(options);
    const texts: string[] = [];
    const steer = (id: string) => protocol.steerTurn(id, { content: 'Change direction' });
    for await (const event of protocol.sendMessage(session, { sessionId: 'host', content: 'cancel fixture turn' })) {
      if (event.type !== 'text') continue;
      texts.push(event.content!);
      if (event.content === 'waiting') {
        expect(await steer('other')).toBe('unavailable');
        expect(await protocol.steerTurn('host', { content: '/compact' })).toBe('unavailable');
        expect(await steer('host')).toBe('accepted');
      }
    }
    expect(texts).toEqual(['waiting', 'redirected']);
    expect(await steer('host')).toBe('unavailable');
  });

  it('does not send a follow-up when the original turn ends during prompt preparation', async () => {
    const { protocol } = createProtocol('fixture-key');
    const session = await protocol.createSession(options);
    const cancellation = new AbortController();
    for await (const event of protocol.sendMessage(session, {
      sessionId: 'host', content: 'cancel fixture turn', abortSignal: cancellation.signal,
    })) {
      if (event.type !== 'text') continue;
      const followUp = protocol.steerTurn('host', { content: 'Change direction' });
      cancellation.abort();
      expect(await followUp).toBe('unavailable');
    }
  });

  it('cancels an active turn through ACP', async () => {
    const { protocol } = createProtocol('fixture-key');
    const session = await protocol.createSession(options);
    const cancellation = new AbortController();
    const events: ProtocolEvent[] = [];

    for await (const event of protocol.sendMessage(session, { content: 'cancel fixture turn', abortSignal: cancellation.signal })) {
      events.push(event);
      if (event.type === 'text') cancellation.abort();
    }

    expect(events).toContainEqual(expect.objectContaining({ type: 'text', content: 'waiting' }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'complete', metadata: { stopReason: 'cancelled' },
    }));
  });

  it.each([
    ['ask fixture form', { action: 'accept', content: { release: 'stable' } }],
    ['ask fixture request form', { action: 'decline' }],
  ] as const)('returns the elicitation response for %s', async (content, response) => {
    const handler = vi.fn<AcpFormElicitationHandler>().mockResolvedValue(response);
    const { protocol } = createProtocol('fixture-key', handler);
    const session = await protocol.createSession(options);
    const events = await Array.fromAsync(protocol.sendMessage(session, { content, sessionId: 'local-session' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'text', content: JSON.stringify(response) }));
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'form', message: 'Choose a release' }),
      expect.objectContaining({ sessionId: 'local-session', workspacePath: options.workspacePath }),
    );
  });

  it('cancels an unanswered elicitation when the turn is cancelled', async () => {
    const turn = new AbortController();
    const ready = Promise.withResolvers<void>();
    const handler = vi.fn<AcpFormElicitationHandler>().mockImplementation(async (_request, { signal }) => {
      const cancelled = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      ready.resolve();
      await cancelled;
      return { action: 'decline' };
    });
    const { protocol } = createProtocol('fixture-key', handler);
    const session = await protocol.createSession(options);
    const running = Array.fromAsync(protocol.sendMessage(session, {
      content: 'ask fixture form', sessionId: 'local-session', abortSignal: turn.signal,
    }));
    await ready.promise;
    turn.abort();
    expect(await running).toContainEqual(expect.objectContaining({
      type: 'text', content: '{"action":"cancel"}',
    }));
  });

  it('cancels elicitation tied to a different request without showing a form', async () => {
    const handler = vi.fn<AcpFormElicitationHandler>();
    const { protocol } = createProtocol('fixture-key', handler);
    const session = await protocol.createSession(options);
    const events = await Array.fromAsync(protocol.sendMessage(session, {
      content: 'ask fixture stale form', sessionId: 'local-session',
    }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'text', content: '{"action":"cancel"}' }));
    expect(handler).not.toHaveBeenCalled();
  });

  it('uses the lightweight connection for discovery and switches to a worker for HTTP MCP', async () => {
    const launch = vi.fn((_command: string, args: string[], spawnOptions: SpawnOptions) => {
      const flags = args.includes('--process-per-session') ? ['check-mcp', ...args] : args;
      return spawn(process.execPath, [fixture, ...flags], spawnOptions);
    });
    const protocol = new AntigravityACPProtocol({ spawnProcess: launch as unknown as typeof spawn });
    protocol.setApiKey('fixture-key');
    protocols.push(protocol);
    await expect(protocol.discoverModels(options.workspacePath)).resolves.toHaveLength(3);
    await expect(protocol.createSession({
      ...options,
      mcpServers: {
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp@0.0.82', '--headless', '--isolated'] },
        'aifredas-http': { type: 'http', url: 'http://127.0.0.1:4040/mcp' } as unknown as MCPServerConfig,
      },
    })).resolves.toMatchObject({ deliveredMcpServerCount: 2 });
    expect(launch).toHaveBeenNthCalledWith(1, expect.stringMatching(/agy/), ['acp'], expect.anything());
    expect(launch).toHaveBeenNthCalledWith(2, expect.stringMatching(/agy/), ['acp', '--process-per-session'], expect.anything());
  });

  it('delivers systemPrompt natively via _meta.antigravity.systemPrompt.append and uses single-process HTTP MCP on modern agy', async () => {
    const launch = vi.fn((_command: string, args: string[], spawnOptions: SpawnOptions) =>
      spawn(process.execPath, [fixture, 'modern-caps', ...args], spawnOptions));
    const protocol = new AntigravityACPProtocol({ spawnProcess: launch as unknown as typeof spawn });
    protocols.push(protocol);

    const session = await protocol.createSession({
      ...options,
      systemPrompt: 'Native Antigravity addendum.',
      mcpServers: { nimbalyst: { type: 'http', url: 'http://127.0.0.1:4040/mcp' } },
    });
    protocol.setPendingHookContext('local-s1', ['worktree bootstrap: ok']);
    const events = await Array.fromAsync(protocol.sendMessage(session, { content: 'report modern prompt', sessionId: 'local-s1' }));
    const payload = JSON.parse(events.find(e => e.type === 'text')?.content ?? '{}');

    expect(payload).toEqual({
      nativeSystemPrompt: 'Native Antigravity addendum.',
      hasSystemResource: false,
      hookContext: 'worktree bootstrap: ok',
      workerFlag: false,
    });
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0][1]).not.toContain('--process-per-session');

    // Hook context stays in a resource block so leading /<skill> commands remain intact on Turn 1.
    protocol.setPendingHookContext('local-s1', ['SessionStart info']);
    const slashEvents = await Array.fromAsync(protocol.sendMessage(session, { content: '/deliver fix', sessionId: 'local-s1' }));
    expect(JSON.parse(slashEvents.find(e => e.type === 'text')?.content ?? '{}')).toEqual({
      text: '/deliver fix',
      hookContext: 'SessionStart info',
    });

    // Compaction with continuation instructions also passes cleanly without resource wrappers.
    const compactEvents = await Array.fromAsync(protocol.sendMessage(session, { content: '/compact keep findings', sessionId: 'local-s1' }));
    expect(compactEvents).toContainEqual(expect.objectContaining({
      type: 'complete',
      metadata: { stopReason: 'end_turn', contextCompacted: true },
    }));

    // Fork delivers the native system prompt as well.
    const forked = await protocol.forkSession(session.id, { ...options, systemPrompt: 'Forked native prompt.' });
    const forkEvents = await Array.fromAsync(protocol.sendMessage(forked, { content: 'report modern prompt', sessionId: 'local-s2' }));
    expect(JSON.parse(forkEvents.find(e => e.type === 'text')?.content ?? '{}')).toMatchObject({
      nativeSystemPrompt: 'Forked native prompt.',
      hasSystemResource: false,
    });
  });

  it('sends native PDF blob resources and inline audio blocks when promptCapabilities.audio is advertised', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'antigravity-multimodal-'));
    try {
      const pdfBytes = Buffer.from('%PDF-1.4\nfixture');
      const audioBytes = Buffer.from('RIFFfixture');
      const pdfPath = join(cwd, 'spec.pdf');
      const audioPath = join(cwd, 'note.wav');
      await Promise.all([writeFile(pdfPath, pdfBytes), writeFile(audioPath, audioBytes)]);
      const { protocol } = createProtocol(undefined, undefined, 'modern-caps');
      const session = await protocol.createSession({ workspacePath: cwd });
      const events = await Array.fromAsync(protocol.sendMessage(session, {
        content: 'report fixture attachments',
        attachments: [
          { id: 'pdf', type: 'pdf', filename: 'spec.pdf', filepath: pdfPath, mimeType: 'application/pdf', size: pdfBytes.length, addedAt: 0 },
          { id: 'audio', type: 'document', filename: 'note.wav', filepath: audioPath, mimeType: 'audio/wav', size: audioBytes.length, addedAt: 0 },
        ],
      }));
      expect(JSON.parse(events.find(e => e.type === 'text')?.content ?? '{}')).toEqual({
        pdf: 'application/pdf',
        pdfData: pdfBytes.toString('base64'),
        audio: 'audio/wav',
        audioData: audioBytes.toString('base64'),
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('writes managed config/skills.json for extra skills and allowlist restrictions without mutating ~/.gemini', async () => {
    const root = await mkdtemp(join(tmpdir(), 'antigravity-skills-home-'));
    try {
      const source = join(root, 'native');
      await mkdir(join(source, 'config', 'skills', 'user-skill'), { recursive: true });
      await mkdir(join(source, 'config', 'plugins', 'p1'), { recursive: true });
      await mkdir(join(source, 'skills', 'legacy-skill'), { recursive: true });
      await writeFile(join(source, 'config', 'skills.json'), '{"entries":[{"path":"/team/skills"}]}\n');

      const unrestricted = join(root, 'managed-unrestricted');
      await prepareAntigravityManagedHome(source, unrestricted, false, false, false, {
        extraDirectories: ['/ws/.agents/skills/linked', '/ws/.claude/skills/extra'],
        excludedNames: [],
        restricted: false,
      });
      const unrestrictedManifest = JSON.parse(await readFile(join(unrestricted, 'config', 'skills.json'), 'utf8'));
      expect(unrestrictedManifest).toEqual({
        inherits: [{ path: join(source, 'config', 'skills.json') }],
        entries: [{ path: '/ws/.agents/skills/linked' }, { path: '/ws/.claude/skills/extra' }],
      });

      const restricted = join(root, 'managed-restricted');
      await prepareAntigravityManagedHome(source, restricted, false, false, false, {
        extraDirectories: ['/ws/.agents/skills/deliver'],
        excludedNames: ['pr-review', 'other-skill'],
        restricted: true,
      });
      const restrictedManifest = JSON.parse(await readFile(join(restricted, 'config', 'skills.json'), 'utf8'));
      expect(restrictedManifest).toEqual({
        entries: [{ path: '/ws/.agents/skills/deliver' }],
        exclude: ['pr-review', 'other-skill'],
      });
      await expect(readFile(join(restricted, 'config', 'skills', 'user-skill', 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(restricted, 'skills', 'legacy-skill', 'SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('normalizes search_web, list_dir, delegation tools, search/target inputs, and replayed first-party MCP names', () => {
    expect(normalizeAntigravityToolName('search_web', [], {}, 'search_web')).toBe('WebSearch');
    expect(normalizeAntigravityToolName('list_dir', [], {}, 'list_dir')).toBe('LS');
    expect(normalizeAntigravityToolName('invoke_subagent', [], {}, 'invoke_subagent')).toBe('Agent');
    expect(normalizeAntigravityToolName('swarm', [], {}, 'swarm')).toBe('Agent');
    expect(normalizeAntigravityToolName('run_workflow', [], {}, 'run_workflow')).toBe('Agent');
    expect(normalizeAntigravityToolName('define_subagent', [], {}, 'define_subagent')).toBe('Agent');
    expect(normalizeAntigravityToolInput({ SearchDirectory: '/ws/src', Pattern: '*.ts' })).toMatchObject({
      path: '/ws/src', pattern: '*.ts',
    });
    expect(normalizeAntigravityToolInput({ TargetFile: '/ws/a.ts' })).toMatchObject({ file_path: '/ws/a.ts' });
    const replayed = mapAntigravitySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'c-1',
      title: 'Run mcp_nimbalyst-host_spawn_session',
      kind: 'other',
      status: 'pending',
      rawInput: { prompt: 'hi' },
    }, '/ws');
    expect(replayed).toContainEqual(expect.objectContaining({
      type: 'tool_call',
      toolCall: expect.objectContaining({ name: 'mcp__nimbalyst-host__spawn_session' }),
    }));
  });
});
