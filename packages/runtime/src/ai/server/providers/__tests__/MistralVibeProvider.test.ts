// @vitest-environment node

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { AgentMessagesRepository } from '../../../../storage/repositories/AgentMessagesRepository';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import { AgentTurnInterruptedError } from '../../protocols/ProtocolInterface';
import * as mcpServerConfig from '../../services/mcpServerConfig';
import type { DocumentContext } from '../../types';
import { buildCodexSystemPrompt } from '../codex/codexSystemPrompt';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { MistralVibeProvider } from '../MistralVibeProvider';

it('counts overlapping Vibe turns through cancellation without counting an idle provider', async () => {
  vi.useFakeTimers();
  const provider = new MistralVibeProvider();
  try {
    const before = Date.now();
    expect(MistralVibeProvider.hasActivitySince(before)).toBe(false);
    // Missing workspace yields a local error chunk without launching the CLI.
    const first = provider.sendMessage('first');
    const second = provider.sendMessage('second');
    await first.next();
    await second.next();
    await first.return?.();
    expect(MistralVibeProvider.hasActivitySince(Date.now())).toBe(true);
    vi.advanceTimersByTime(1);
    await second.next();
    expect(MistralVibeProvider.hasActivitySince(before)).toBe(true);
    expect(MistralVibeProvider.hasActivitySince(Date.now())).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('uses the shared app guidance with Vibe tools and respects the session summary policy', async () => {
  class TestProvider extends MistralVibeProvider {
    guidance(context: DocumentContext, sessionId: string) {
      return this.buildSessionSystemPrompt(context, sessionId);
    }
  }

  const metadata = {
    sessionDirective: 'Use the documented delivery procedure.',
    startupSkills: ['deliver'],
    generateSummary: false,
  };
  const session = vi.spyOn(AISessionsRepository, 'get').mockResolvedValue({
    id: 'vibe-session',
    provider: 'mistral-vibe',
    messages: [],
    createdAt: 0,
    updatedAt: 0,
    metadata,
  });
  const naming = vi.spyOn(mcpServerConfig, 'isInternalMcpServerEnabled').mockReturnValue(true);
  try {
    const context = { worktreePath: '/workspace/topic', hasBeenNamed: true } as DocumentContext;
    const provider = new TestProvider();
    const vibe = await provider.guidance(context, 'vibe-session');
    const codex = buildCodexSystemPrompt({
      documentContext: context,
      isMetaAgent: false,
      workflowPreset: 'default',
      hasOutOfBandNaming: true,
      generateSummary: false,
    });
    for (const section of ['## Interactive input', '## Context and discovery', '## Worktree']) {
      expect(vibe).toContain(section);
      expect(codex).toContain(section);
    }
    expect(vibe).toMatch(/## Worktree\n[^\n]*\/workspace\/topic[^\n]*\bbranch\b/);
    expect(vibe).toContain('The name is assigned out-of-band');
    expect(vibe).not.toContain('Include `name` in that first call');
    const unnamedVibe = await provider.guidance({ ...context, hasBeenNamed: false }, 'unnamed-session');
    expect(unnamedVibe).toContain('Include `name` in that first call');
    expect(vibe).toContain('Review skills: deliver.');
    expect(vibe).toContain('skill.read');
    expect(vibe).toContain('call skill.read with the skill name and follow the full skill');
    expect(vibe).toContain('A target-not-found result means that edit changed nothing. Keep earlier successful edits.');
    expect(vibe).toContain('Complete the requested edit before updating cross-references.');
    expect(vibe).toContain('Load the managed coordinate skill before spawning or directing Nimbalyst workers');
    expect(vibe).toContain('call nimbalyst-host/consume_session_inbox once with a bounded waitMs');
    expect(vibe).toContain('end the turn so the completion message can resume it');
    expect(codex).not.toContain('call skill.read');
    expect(vibe).toContain(metadata.sessionDirective);
    expect(vibe).not.toContain('functions.exec');
    expect(vibe).not.toContain('search_codex_skills');
    expect(vibe).not.toContain('Before each final response, call update_session_summary');

    metadata.generateSummary = true;
    expect(await provider.guidance(context, 'vibe-session')).toContain(
      'Before each final response, call update_session_summary',
    );
  } finally {
    session.mockRestore();
    naming.mockRestore();
  }
});

it.each(['complete', 'error', 'interrupted'])('persists Vibe updates in batches before a textless turn ends (%s)', async end => {
  // Cross the queue's batch threshold and leave a partial batch to drain.
  const updates = Array.from({ length: 317 }, (_, index) => ({
    method: 'session/update',
    params: { sessionId: 'vibe', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: String(index) } } },
  }));
  class TestProvider extends MistralVibeProvider {
    protected override resolveExecutable() { return process.execPath; }
    protected override async configureProtocol() {
      Object.assign(this.protocol, {
        resumeSession: async () => ({ id: 'vibe' }),
        async *sendMessage() {
          for (const rawEvent of updates) yield { type: 'raw_event', metadata: { rawEvent } };
          if (end === 'interrupted') throw new AgentTurnInterruptedError('stopped');
          yield { type: end };
        },
        destroy() {},
      });
    }
  }
  const session = vi.spyOn(AISessionsRepository, 'get').mockResolvedValue(null);
  const write = vi.spyOn(AgentMessagesRepository, 'createMany').mockResolvedValue(undefined);
  BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' }));
  const provider = new TestProvider();
  try {
    await provider.initialize({ model: 'mistral-vibe:test' });
    provider.setProviderSessionData('session', { providerSessionId: 'vibe' });
    const turn = provider.sendMessage('hello', undefined, 'session', [], process.cwd());
    try {
      if (end === 'interrupted') {
        await expect(turn.next()).rejects.toBeInstanceOf(AgentTurnInterruptedError);
      } else {
        expect((await turn.next()).value).toMatchObject({ type: end });
      }
      const batches = write.mock.calls.map(([rows]) => rows).filter(rows => rows[0].direction === 'output');
      expect(batches).toHaveLength(2);
      expect(batches.flat().map(row => JSON.parse(row.content))).toEqual(updates);
    } finally {
      await turn.return();
    }
  } finally {
    provider.destroy();
    BaseAgentProvider.setTrustChecker(null);
    write.mockRestore();
    session.mockRestore();
  }
});

const probe = vi.hoisted(() => ({ home: '', startBackgroundWorker: false }));
vi.mock('../../protocols/MistralVibeACPProtocol', () => ({
  MISTRAL_VIBE_EXECUTABLE: 'vibe-acp',
  MISTRAL_VIBE_INSTALL_PATHS: [],
  MistralVibeACPProtocol: class {
    private spawnProcess: typeof spawn;
    private child?: ChildProcess;

    constructor(options?: { env?: Record<string, string>; spawnProcess?: typeof spawn }) {
      if (options?.env) probe.home = options.env.VIBE_HOME;
      this.spawnProcess = options?.spawnProcess ?? spawn;
    }
    async discoverModels() {
      const config = join(probe.home, 'config.toml');
      const settings = await readFile(config, 'utf8');
      if (settings === 'invalid') throw new Error('Invalid Vibe config');
      if (settings === 'default-only') return [{ id: 'mistral-vibe:default' }];
      expect(settings).toBe('active_model = "preferred"\n');
      await writeFile(config, 'active_model = "last-model-in-catalog"\n');
      return [{ id: 'mistral-vibe:discovered', name: 'Discovered', provider: 'mistral-vibe' }];
    }
    async readAccountUsage(workspace: string) {
      expect(workspace).toBe(join(probe.home, 'workspace'));
      expect(await readdir(workspace)).toEqual([]);
      expect(await readFile(join(probe.home, 'config.toml'), 'utf8')).toBe('active_model = "preferred"\n');
      if (process.platform !== 'win32') {
        const plugin = join(probe.home, 'logs', 'plugins', 'immutable-cache');
        await mkdir(plugin, { recursive: true });
        await writeFile(join(plugin, 'SKILL.md'), 'test');
        await chmod(plugin, 0o500);
      }
      if (probe.startBackgroundWorker) {
        const backgroundScript = `
          const fs = require('node:fs');
          const home = process.argv[1];
          console.log('ready');
          setTimeout(() => fs.mkdirSync(home, { recursive: true }), 700);
        `;
        const parentScript = `
          const { spawn } = require('node:child_process');
          const worker = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]]);
          worker.stdout.pipe(process.stdout);
          setInterval(() => {}, 1_000);
        `;
        this.child = this.spawnProcess(process.execPath, ['-e', parentScript, backgroundScript, probe.home]);
        await once(this.child.stdout!, 'data');
      }
      return { utilization: 23.4, resetsAt: '2027-01-01T00:00:00Z' };
    }
    destroy() { this.child?.kill(); }
  },
}));

it('reads Vibe account usage without an active app session', async () => {
  const userHome = await mkdtemp(join(tmpdir(), 'vibe-test-home-'));
  vi.stubEnv('VIBE_HOME', userHome);
  MistralVibeProvider.configureLoaders({
    mcpConfigLoader: null, shellEnvironmentLoader: null, enhancedPathLoader: null,
    executablePathLoader: () => 'vibe-acp',
  });
  try {
    await writeFile(join(userHome, 'config.toml'), 'active_model = "preferred"\n');
    expect(await MistralVibeProvider.readAccountUsage()).toEqual({
      utilization: 23.4, resetsAt: '2027-01-01T00:00:00Z',
    });
    await expect(readdir(probe.home)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.unstubAllEnvs();
    await rm(userHome, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('stops the Vibe background worker before removing the probe home', async () => {
  const userHome = await mkdtemp(join(tmpdir(), 'vibe-test-home-'));
  vi.stubEnv('VIBE_HOME', userHome);
  probe.startBackgroundWorker = true;
  MistralVibeProvider.configureLoaders({
    mcpConfigLoader: null, shellEnvironmentLoader: null, enhancedPathLoader: null,
    executablePathLoader: () => 'vibe-acp',
  });
  try {
    await writeFile(join(userHome, 'config.toml'), 'active_model = "preferred"\n');
    expect(await MistralVibeProvider.readAccountUsage()).toMatchObject({ utilization: 23.4 });
    await delay(800);
    await expect(readdir(probe.home)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    probe.startBackgroundWorker = false;
    vi.unstubAllEnvs();
    await rm(userHome, { recursive: true, force: true });
    await rm(probe.home, { recursive: true, force: true });
  }
});

it('uses the signed-in settings to discover Vibe models without changing the active model', async () => {
  const userHome = await mkdtemp(join(tmpdir(), 'vibe-test-home-'));
  const config = join(userHome, 'config.toml');
  const preferences = 'active_model = "preferred"\n';
  vi.stubEnv('VIBE_HOME', userHome);
  MistralVibeProvider.configureLoaders({
    mcpConfigLoader: null, shellEnvironmentLoader: null, enhancedPathLoader: null,
    executablePathLoader: () => 'vibe-acp',
  });
  try {
    await writeFile(config, preferences);
    expect(await MistralVibeProvider.getModels()).toMatchObject([{ id: 'mistral-vibe:discovered' }]);
    expect(probe.home).not.toBe(userHome);
    expect(await readFile(config, 'utf8')).toBe(preferences);
    await expect(readFile(join(probe.home, 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(config, 'default-only');
    await expect(MistralVibeProvider.getModels()).rejects.toThrow('no named models');
    await writeFile(config, 'invalid');
    await expect(MistralVibeProvider.getModels()).rejects.toThrow('Invalid Vibe config');
    await expect(readFile(join(probe.home, 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    MistralVibeProvider.configureLoaders({
      mcpConfigLoader: null, shellEnvironmentLoader: null, enhancedPathLoader: null, executablePathLoader: null,
    });
    vi.unstubAllEnvs();
    await rm(userHome, { recursive: true, force: true });
  }
});

it('limits the Vibe process to the session skill allowlist', async () => {
  const sessions: Record<string, Record<string, unknown>> = {
    listed: { skillAllowlist: ['aifredas-domain', 'ui-review'] },
    none: { skillAllowlist: [] },
    open: {},
  };
  const get = vi.spyOn(AISessionsRepository, 'get').mockImplementation(async (id: string) => ({
    id, provider: 'mistral-vibe', messages: [], createdAt: 0, updatedAt: 0, metadata: sessions[id],
  }) as never);
  class TestProvider extends MistralVibeProvider {
    envFor(sessionId: string) {
      let env: Record<string, string> | null = null;
      // The protocol class is mocked in this file; stub the setters configureProtocol calls.
      Object.assign(this.protocol, {
        setSkipDefaultInstructions() {},
        setExecutablePath() {},
        setProcessEnv(value: Record<string, string> | null) { env = value; },
      });
      return this.configureProtocol('/bin/vibe-acp', { KEEP: '1' }, sessionId).then(() => env);
    }
  }
  try {
    expect(await new TestProvider().envFor('listed')).toEqual({ KEEP: '1', VIBE_ENABLED_SKILLS: '["aifredas-domain","ui-review"]' });
    expect(await new TestProvider().envFor('none')).toEqual({ KEEP: '1', VIBE_ENABLED_SKILLS: '["re:^$"]' });
    expect(await new TestProvider().envFor('open')).toEqual({ KEEP: '1' });
  } finally {
    get.mockRestore();
  }
});
