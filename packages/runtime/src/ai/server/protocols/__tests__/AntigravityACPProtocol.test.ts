// @vitest-environment node
import { fileURLToPath } from 'node:url';
import { spawn, type SpawnOptions } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
});
