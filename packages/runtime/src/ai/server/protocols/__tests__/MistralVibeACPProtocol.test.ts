// @vitest-environment node

import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MistralVibeACPProtocol } from '../MistralVibeACPProtocol';
import { readVibePreparedContext } from '../../providers/vibeContextInspection';
import { mapVibeSessionUpdate } from '../headless/MistralVibeRecordMapper';
import { resolveVibeSteeringLaunch } from '../headless/vibeSteeringLauncher';
import type { ProtocolEvent } from '../ProtocolInterface';

const fixture = fileURLToPath(new URL('./fixtures/mockVibeAcpAgent.mjs', import.meta.url));
const options = {
  workspacePath: process.cwd(),
  model: 'mistral-vibe:default',
  mcpServers: {
    nimbalyst: {
      command: '',
      type: 'http' as const,
      url: 'http://localhost:7000/mcp/core',
      headers: { Authorization: 'Bearer test-token' },
    },
    external: { command: 'external-mcp' },
    legacy: { command: '', type: 'sse' as const, url: 'http://localhost:7000/sse' },
  },
  raw: { permissionsPath: '/trusted-workspace' },
};

describe('Mistral Vibe ACP', () => {
  it.each([true, false])('delivers guidance accurately when native support is %s', async (native) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vibe-native-guidance-'));
    const log = path.join(dir, 'guidance-log');
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args: [fixture], env: {
      VIBE_GUIDANCE_LOG: log, VIBE_NATIVE_GUIDANCE: native ? '1' : '',
    } });
    try {
      const first = { ...options, systemPrompt: 'First host instruction' };
      const changed = {
        ...options,
        systemPrompt: 'Updated host instruction',
        mcpServers: {
          ...options.mcpServers,
          'nimbalyst-awm': { command: '', type: 'http' as const, url: 'http://localhost:7000/mcp/ext/awm' },
        },
      };
      const created = await protocol.createSession(first);
      for (const turnOptions of [first, changed]) {
        const session = await protocol.resumeSession(created.id, turnOptions);
        expect(session.id).toBe(created.id);
        for await (const _ of protocol.sendMessage(session, { content: '/report-config', sessionId: 'native-guidance-test' })) {
          // Drain the turn before reusing the connection.
        }
      }
      const calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      const startup = calls.filter(([method]) => method === '_nimbalyst/startup_instructions').map(([, text]) => text);
      expect(startup[0]).toBe(first.systemPrompt);
      const prompts = calls.filter(([method]) => method === 'session/prompt').map(([, blocks]) => blocks);
      expect(prompts.map((blocks) => blocks.map(({ type }: { type: string }) => type)))
        .toEqual(native ? [['text'], ['text']] : [['resource', 'text'], ['resource', 'text']]);
      const changedGuidance = native ? startup[1] : JSON.stringify(prompts[1][0]);
      for (const text of [changed.systemPrompt, 'awm_report', 'mcp_nimbalyst_awm', 'search_tool_functions', 'run_typescript']) {
        expect(changedGuidance).toContain(text);
      }
      expect(changedGuidance).not.toContain('awm_design_report');
      expect(readVibePreparedContext('native-guidance-test')?.request).toMatchObject({
        attachments: 0,
        categories: expect.arrayContaining([expect.objectContaining({
          reason: expect.stringContaining(native ? 'native Vibe system instructions' : 'ACP resource'),
        })]),
      });
    } finally {
      protocol.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes default instruction exclusion only to a compatible launcher', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vibe-instructions-'));
    const entrypoint = path.join(dir, 'vibe-acp');
    const interpreter = path.join(dir, 'python');
    try {
      await writeFile(entrypoint, `#!${interpreter}\nfrom vibe.acp.entrypoint import main\n`);
      const normal = resolveVibeSteeringLaunch(entrypoint, []);
      expect(normal.command).toBe(interpreter);
      expect(normal.args).toHaveLength(2);
      expect(resolveVibeSteeringLaunch(entrypoint, [], true)).toEqual({
        ...normal, args: [...normal.args, '--nimbalyst-skip-default-instructions'],
      });
      expect(() => resolveVibeSteeringLaunch(process.execPath, [], true)).toThrow(/compatible Python installation/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resumes an interrupted Vibe turn and refreshes guidance for the following turn', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'vibe-resume-guidance-'));
    const entrypoint = path.join(dir, 'vibe-acp');
    const bridgeFixture = fileURLToPath(new URL('./fixtures/vibeResumeGuidance.py', import.meta.url));
    try {
      await writeFile(entrypoint, `#!${path.join(dir, 'python')}\nfrom vibe.acp.entrypoint import main\n`);
      const { args } = resolveVibeSteeringLaunch(entrypoint, []);
      execFileSync(process.platform === 'win32' ? 'python' : 'python3', [bridgeFixture], {
        input: args[1],
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('cancels sustained reasoning repetition and leaves the ACP session reusable', async () => {
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args: [fixture] });
    try {
      const session = await protocol.createSession(options);
      const events: ProtocolEvent[] = [];
      const stream = (async () => {
        for await (const event of protocol.sendMessage(session, { content: '/repeat-reasoning' })) events.push(event);
      })();
      await expect(stream).rejects.toThrow('repeating its reasoning');
      expect(events.find(({ type }) => type === 'complete')).toBeUndefined();
      expect(events.some(({ metadata }) => {
        const raw = metadata?.rawEvent as { type?: string; response?: { stopReason?: string } } | undefined;
        return raw?.type === 'session/prompt_result' && raw.response?.stopReason === 'cancelled';
      })).toBe(true);

      const next: ProtocolEvent[] = [];
      for await (const event of protocol.sendMessage(session, { content: '/reasoning-with-progress' })) next.push(event);
      expect(next.find(({ type }) => type === 'error')).toBeUndefined();
      expect(next.find(({ type }) => type === 'complete')).toBeDefined();
    } finally {
      protocol.destroy();
    }
  });

  it.each([true, false])('delivers to an active turn or reports missing steering support (%s)', async (supported) => {
    let permissionRequested!: () => void;
    const waitingForPermission = new Promise<void>(resolve => { permissionRequested = resolve; });
    let allow!: (value: { decision: 'allow'; scope: 'once' }) => void;
    const permission = new Promise<{ decision: 'allow'; scope: 'once' }>(resolve => { allow = resolve; });
    const protocol = new MistralVibeACPProtocol({
      command: process.execPath,
      args: [fixture],
      env: { VIBE_STEERING: supported ? '1' : '' },
      onPermissionRequest: async () => {
        permissionRequested();
        return permission;
      },
    });
    try {
      const session = await protocol.createSession(options);
      const events: ProtocolEvent[] = [];
      const streaming = (async () => {
        for await (const event of protocol.sendMessage(session, {
          content: 'First message',
          sessionId: 'active-host-session',
          attachments: [{ id: 'image', type: 'image', filename: 'fixture.png', mimeType: 'image/png', filepath: fixture, size: 1, addedAt: 0 }],
        })) events.push(event);
      })();
      await waitingForPermission;
      expect(protocol.hasNativeWait('active-host-session')).toBe(false);
      await expect(protocol.steerTurn('active-host-session', 'queued-id', { content: 'Automatic follow-up' }, true))
        .resolves.toBe('unavailable');
      await expect(protocol.steerTurn('other-host-session', 'queued-id', { content: 'Wrong session' })).resolves.toBe('unavailable');
      await expect(protocol.steerTurn('active-host-session', 'queued-id', { content: 'Follow-up' }))
        .resolves.toBe(supported ? 'accepted' : 'unsupported');
      allow({ decision: 'allow', scope: 'once' });
      await streaming;
      expect(events.filter(event => event.type === 'text').map(event => event.content))
        .toEqual(supported ? ['Follow-up', 'Done.'] : ['Done.']);
      await expect(protocol.steerTurn('active-host-session', 'queued-id', { content: 'After completion' })).resolves.toBe('unavailable');
    } finally {
      allow({ decision: 'allow', scope: 'once' });
      protocol.destroy();
    }
  });

  it('wakes on a running native wait and stops tracking it when the turn ends', async () => {
    let notify!: (sessionId: string) => void;
    const waiting = new Promise<string>(resolve => { notify = resolve; });
    const onNativeWait = vi.fn(notify);
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args: [fixture], onNativeWait });
    try {
      const session = await protocol.createSession(options);
      const text: Array<string | undefined> = [];
      const streaming = (async () => {
        for await (const event of protocol.sendMessage(session, { content: '/native-wait', sessionId: 'waiting-host' })) {
          if (event.type === 'text') text.push(event.content);
        }
      })();
      await expect(waiting).resolves.toBe('waiting-host');
      expect(protocol.hasNativeWait('waiting-host')).toBe(true);
      expect(protocol.hasNativeWait('other-host')).toBe(false);
      await expect(protocol.steerTurn('waiting-host', 'queued-id', { content: 'Child result' }, true)).resolves.toBe('accepted');
      await streaming;
      expect(text).toEqual(['Child result']);
      expect(onNativeWait).toHaveBeenCalledTimes(1);
      expect(protocol.hasNativeWait('waiting-host')).toBe(false);
    } finally {
      protocol.destroy();
    }
  });

  it.each(['current', 'legacy'])('reads %s native account fields with no app session', async (format) => {
    const args = format === 'current' ? [fixture, '--camel-case-budget'] : [fixture];
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args });
    try {
      expect(await protocol.readAccountUsage(options.workspacePath)).toEqual({
        utilization: 23.4, resetsAt: '2027-01-01T00:00:00Z',
      });
    } finally {
      protocol.destroy();
    }
  });

  it.each(['grant', 'create', 'declined', 'untrusted-source', 'unrelated', 'older-cli'])(
    'inherits native trust only for an eligible checkout (%s)', async (trustCase) => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'vibe-worktree-trust-')));
      const primary = path.join(root, 'primary');
      const worktree = path.join(root, 'worktree');
      const log = path.join(root, 'trust-log');
      const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore' });
      const protocol = new MistralVibeACPProtocol({
        command: process.execPath,
        args: [fixture],
        env: { VIBE_TRUST_CASE: trustCase, VIBE_TRUST_LOG: log, VIBE_TRUST_PRIMARY: primary },
      });
      try {
        git('init', primary);
        git('-C', primary, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'Initial');
        if (trustCase === 'unrelated') git('init', worktree);
        else git('-C', primary, 'worktree', 'add', '--detach', worktree);

        const sessionOptions = {
          ...options, workspacePath: worktree, raw: { permissionsPath: primary },
        };
        if (trustCase === 'create') await protocol.createSession(sessionOptions);
        else await protocol.resumeSession('vibe-session', sessionOptions);

        const calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
        const expected = [];
        if (trustCase !== 'unrelated') expected.push(['_trust/status', { cwd: primary }]);
        if (trustCase === 'grant' || trustCase === 'create' || trustCase === 'declined') {
          expected.push(['_trust/status', { cwd: worktree }]);
        }
        if (trustCase === 'grant' || trustCase === 'create') {
          expected.push(['session/new', { cwd: worktree, hasServers: false }]);
          expected.push(['_trust/decision', { sessionId: 'vibe-session', cwd: worktree, decision: 'trust_cwd' }]);
        }
        expected.push([trustCase === 'create' ? 'session/new' : 'session/load', { cwd: worktree, hasServers: true }]);
        expected.push(['session/set_config_option', { sessionId: 'vibe-session', configId: 'mode', value: 'ask' }]);
        expect(calls).toEqual(expected);
      } finally {
        protocol.destroy();
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it('discovers grouped models and the effort options for each model', async () => {
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args: [fixture] });
    try {
      const models = await protocol.discoverModels(options.workspacePath);
      expect(models).toMatchObject([
        { id: 'mistral-vibe:default', effortLevels: ['high'], supportsThinkingOff: true },
        { id: 'mistral-vibe:mistral-medium', effortLevels: ['high'], supportsThinkingOff: true },
        { id: 'mistral-vibe:deepseek', effortLevels: ['low', 'high', 'max'], supportsThinkingOff: true },
      ]);
    } finally {
      protocol.destroy();
    }
  });

  it('applies effort after changing the model on create and resume', async () => {
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args: [fixture] });
    try {
      const model = 'mistral-vibe:deepseek';
      const created = await protocol.createSession({ ...options, model, raw: { effortLevel: 'max' } });
      const first: ProtocolEvent[] = [];
      for await (const event of protocol.sendMessage(created, { content: '/report-config' })) first.push(event);
      expect(first).toContainEqual(expect.objectContaining({ type: 'text', content: 'deepseek:max' }));

      const resumed = await protocol.resumeSession(created.id, {
        ...options, model, raw: { effortLevel: 'medium', thinkingMode: 'disabled' },
      });
      const second: ProtocolEvent[] = [];
      for await (const event of protocol.sendMessage(resumed, { content: '/report-config' })) second.push(event);
      expect(second).toContainEqual(expect.objectContaining({ type: 'text', content: 'deepseek:off' }));
    } finally {
      protocol.destroy();
    }
  });

  it('applies a bare model ID from the turn path and switches back within one process', async () => {
    const protocol = new MistralVibeACPProtocol({ command: process.execPath, args: [fixture] });
    const report = async (session: Awaited<ReturnType<typeof protocol.createSession>>) => {
      const events: ProtocolEvent[] = [];
      for await (const event of protocol.sendMessage(session, { content: '/report-config' })) events.push(event);
      return events;
    };
    try {
      // MessageStreamingHandler passes extractModelForProvider's result: no provider prefix.
      const created = await protocol.createSession({ ...options, model: 'deepseek', raw: { effortLevel: 'low' } });
      expect(created.appliedModel).toBe('mistral-vibe:deepseek');
      expect(await report(created)).toContainEqual(expect.objectContaining({ type: 'text', content: 'deepseek:low' }));

      // The cached session config must follow the switch, or returning to the
      // session's first model is skipped as already selected.
      const back = await protocol.resumeSession(created.id, { ...options, model: 'mistral-medium' });
      expect(back.appliedModel).toBe('mistral-vibe:mistral-medium');
      expect(await report(back)).toContainEqual(expect.objectContaining({ type: 'text', content: 'mistral-medium:high' }));
    } finally {
      protocol.destroy();
    }
  });

  it('resumes through a new process and streams permission, edits, context and usage', async () => {
    const onPermissionRequest = vi.fn(async () => ({ decision: 'allow', scope: 'once' } as const));
    const createProtocol = () => new MistralVibeACPProtocol({
      command: process.execPath,
      args: [fixture],
      onPermissionRequest,
    });
    const first = createProtocol();
    let sessionId: string;
    try {
      const session = await first.createSession(options);
      expect(session).toMatchObject({ appliedModel: 'mistral-vibe:mistral-medium', deliveredMcpServerCount: 2 });
      sessionId = session.id;
    } finally {
      first.destroy();
    }

    const resumed = createProtocol();
    try {
      const session = await resumed.resumeSession(sessionId, { ...options, systemPrompt: '規則' });
      expect(session.id).toBe(sessionId);
      const events: ProtocolEvent[] = [];
      for await (const event of resumed.sendMessage(session, {
        content: 'Edit a.txt',
        sessionId: 'host',
        attachments: [{
          id: 'image', type: 'image', filename: 'fixture.png', mimeType: 'image/png',
          filepath: fixture, size: 1, addedAt: 0,
        }],
      })) {
        events.push(event);
      }
      expect(readVibePreparedContext('host')).toMatchObject({
        request: {
          categories: [{ name: 'Nimbalyst guidance', bytes: 6 }, { name: 'User input and document additions', bytes: 10 }],
          configuredMcpServers: 2,
          attachments: 1,
        },
        instructions: '規則',
      });
      expect(onPermissionRequest).toHaveBeenCalledWith(expect.objectContaining({
        nimbalystSessionId: 'host',
        permissionsPath: '/trusted-workspace',
        toolName: 'Edit',
        toolInput: { file_path: 'a.txt' },
      }));
      expect(events).toEqual(expect.arrayContaining([
        { type: 'text', content: 'Done.' },
        { type: 'usage', contextFillTokens: 150, contextWindow: 256000 },
        expect.objectContaining({
          type: 'tool_result',
          toolResult: expect.objectContaining({
            result: expect.objectContaining({
              changes: [expect.objectContaining({ beforeContent: 'one', afterContent: 'two' })],
            }),
          }),
        }),
      ]));
      expect(events.at(-1)).toMatchObject({
        type: 'complete',
        usage: { input_tokens: 100, cache_read_input_tokens: 130, output_tokens: 10, total_tokens: 240 },
      });

      const compact = [];
      for await (const event of resumed.sendMessage(session, { content: '/compact', sessionId: 'host' })) {
        compact.push(event);
      }
      expect(compact).toContainEqual(expect.objectContaining({
        type: 'tool_result', metadata: { contextCompacted: true },
      }));
    } finally {
      resumed.destroy();
    }
  });

  it('preserves an empty measured context and rejects malformed snapshots', () => {
    expect(mapVibeSessionUpdate({ sessionUpdate: 'usage_update', used: 0, size: 32000 })).toEqual([
      { type: 'usage', contextFillTokens: 0, contextWindow: 32000 },
    ]);
    expect(mapVibeSessionUpdate({ sessionUpdate: 'usage_update', used: 100, size: 0 })).toEqual([]);
    expect(mapVibeSessionUpdate({ sessionUpdate: 'usage_update', used: '100', size: 32000 })).toEqual([]);
  });
});
