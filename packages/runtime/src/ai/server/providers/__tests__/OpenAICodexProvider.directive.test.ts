// @vitest-environment node
/**
 * Codex system-prompt inputs that must stay stable for a whole session:
 * developer_instructions are re-sent at the head of every turn, so the session
 * directive and the out-of-band naming decision are read once and frozen.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICodexProvider } from '../OpenAICodexProvider';
import { configureMcpServers } from '../../services/mcpServerConfig';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nativeCodexDelegation } from '../codex/codexSessionHome';

// getModels() cross-checks the OpenAI model catalogue when given an API key;
// keep it off the network (see OpenAICodexProvider.test.ts).
vi.mock('openai', () => ({
  default: class {
    models = { list: async () => ({ data: [] as Array<{ id: string }> }) };
  },
}));

function createAsyncEventStream(events: any[]): AsyncIterable<any> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

describe('OpenAICodexProvider session-stable system prompt', () => {
  it.skipIf(spawnSync('codex', ['--version']).status !== 0)('renders isolated native instructions from persisted creation settings', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'native-codex-startup-'));
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'aifredas');
    try {
      await Promise.all([mkdir(home), mkdir(workspace)]);
      execFileSync('git', ['init', '-q', workspace]);
      await mkdir(path.join(workspace, '.nimbalyst'));
      await writeFile(path.join(workspace, '.nimbalyst/codex.json'), '{"nativeMultiAgent":false}');
      const linked = path.join(root, 'linked-review');
      const gitDir = path.join(workspace, '.git/worktrees/review');
      await mkdir(linked);
      await mkdir(gitDir, { recursive: true });
      await writeFile(path.join(linked, '.git'), 'gitdir: ' + gitDir);
      await writeFile(path.join(gitDir, 'commondir'), '../..');
      expect(await nativeCodexDelegation(linked)).toBe(false);
      expect(await nativeCodexDelegation(linked, true)).toBe(true);
      expect(await nativeCodexDelegation(root)).toBeUndefined();
      await writeFile(path.join(home, 'AGENTS.md'), 'GLOBAL-4e1b');
      await writeFile(path.join(workspace, 'AGENTS.md'), 'REPO-38cf');
      let review = false;
      vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata: review ? {
        skipDefaultInstructions: true, codexSourceHome: home, generateSummary: false,
        instructionSnapshot: { content: 'PROFILE-5f02' }, startupSkills: ['pr-review'],
      } : {} }) as any);
      for (const mode of ['ordinary', 'review', 'reopened']) {
        review = mode !== 'ordinary';
        const provider = new OpenAICodexProvider({ apiKey: 'test-key' });
        await provider.initialize({ model: 'openai-codex:gpt-6.2-sol', apiKey: 'test-key' });
        const create = vi.spyOn((provider as any).protocol, 'createSession').mockRejectedValue(new Error('captured options'));
        for await (const _event of provider.sendMessage('inspect', undefined, review ? 'review' : 'ordinary', [], workspace)) { /* drain */ }
        const { raw } = create.mock.calls[0][0] as { raw: { systemPrompt: string; codexConfigOverrides: Record<string, unknown>; codexEnv?: NodeJS.ProcessEnv } };
        const args = ['debug', 'prompt-input', '-c', 'model="gpt-5.6-sol"', '-c', 'developer_instructions=' + JSON.stringify(raw.systemPrompt)];
        for (const key of ['project_doc_max_bytes', 'features.multi_agent', 'features.multi_agent_v2.disable_native_tools', 'features.multi_agent_v2.root_agent_usage_hint_text', 'skills.include_instructions']) {
          if (key in raw.codexConfigOverrides) args.push('-c', key + '=' + JSON.stringify(raw.codexConfigOverrides[key]));
        }
        expect(raw.codexConfigOverrides['features.multi_agent']).toBe(false);
        const request = execFileSync('codex', args, { cwd: workspace, env: { ...process.env, CODEX_HOME: raw.codexEnv?.CODEX_HOME || home }, timeout: 15000, maxBuffer: 4_000_000 }).toString();
        expect(request.includes('GLOBAL-4e1b')).toBe(!review);
        expect(request.includes('REPO-38cf')).toBe(!review);
        expect(request.includes('PROFILE-5f02')).toBe(review);
        const tools = JSON.parse(request).flatMap((item: { tools?: unknown[] }) => item.tools ?? []);
        expect(JSON.stringify(tools)).not.toContain('spawn_agent');
        expect(request).not.toContain('from inside `functions.exec`. Call `spawn_agent`');
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    configureMcpServers({ mcpServerPort: null, extensionDevServerPort: null });
    OpenAICodexProvider.setMCPConfigLoader(null);
    OpenAICodexProvider.setClaudeSettingsEnvLoader(null);
    OpenAICodexProvider.setShellEnvironmentLoader(null);
    OpenAICodexProvider.setEnhancedPathLoader(null);
    OpenAICodexProvider.setPreEditHookScriptPathResolver(null);
    OpenAICodexProvider.setPreEditSidecarDirResolver(null);
    OpenAICodexProvider.setCodexTransportResolver(null);
    OpenAICodexProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
    OpenAICodexProvider.setPermissionPatternChecker(async () => false);
    OpenAICodexProvider.setPermissionPatternSaver(async () => {});
    OpenAICodexProvider.setSecurityLogger(() => {});
  });

  // developer_instructions are re-sent at the head of every turn, so the
  // directive is read once and frozen, same as claude-code's appended prompt.
  it('appends the session directive from metadata and freezes it for the session', async () => {
    const startThread = vi.fn(() => ({
      id: 'thread-directive',
      runStreamed: async () => ({
        events: createAsyncEventStream([{ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }]),
      }),
    }));
    let sessionDirective = 'Only triage GitHub issues.';
    let skipDefaultInstructions = true;
    vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata: { sessionDirective, skipDefaultInstructions,
      instructionSnapshot: { path: '/profiles/review.md', content: 'Custom reviewer profile.' },
    } }) as any);
    configureMcpServers({ mcpServerPort: 41001 });

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({ Codex: class { startThread = startThread; resumeThread = startThread; } }) as any,
      }
    );
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5.5' });
    const createSession = vi.spyOn((provider as any).protocol, 'createSession');
    const systemPrompts: string[] = [];
    provider.on('promptAdditions', (payload: { systemPromptAddition: string }) => {
      systemPrompts.push(payload.systemPromptAddition);
    });

    for (const message of ['turn one', 'turn two']) {
      for await (const _chunk of provider.sendMessage(message, undefined, 'session-directive', [], process.cwd())) {
        // drain
      }
      sessionDirective = 'Directive edited mid-session.';
      skipDefaultInstructions = false;
    }

    expect(systemPrompts).toHaveLength(2);
    expect(systemPrompts[0]).toContain('Only triage GitHub issues.');
    expect(systemPrompts[0]).toContain('Custom reviewer profile.');
    expect(systemPrompts[1]).toBe(systemPrompts[0]);
    expect(createSession.mock.calls[0][0]).toMatchObject({ raw: { codexConfigOverrides: { project_doc_max_bytes: 0 } } });
  });

  it('applies lean worker options: worker guidance, MCP allowlist over config.toml, memories off, no skill listing', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'codex-lean-'));
    try {
      await writeFile(path.join(home, 'config.toml'), '[mcp_servers.allowed]\ncommand = "a"\n[mcp_servers.other]\ncommand = "b"\n');
      vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata: {
        skipDefaultInstructions: true, codexSourceHome: home, guidanceProfile: 'worker',
        mcpServerAllowlist: ['allowed'], startupSkills: ['pr-review'], generateSummary: false,
      } }) as any);
      const provider = new OpenAICodexProvider({ apiKey: 'test-key' });
      await provider.initialize({ model: 'openai-codex:gpt-5.5', apiKey: 'test-key' });
      const create = vi.spyOn((provider as any).protocol, 'createSession').mockRejectedValue(new Error('captured options'));
      for await (const _event of provider.sendMessage('inspect', undefined, 'lean', [], process.cwd())) { /* drain */ }
      const { raw } = create.mock.calls[0][0] as { raw: { systemPrompt: string; codexConfigOverrides: Record<string, any> } };
      expect(raw.codexConfigOverrides).toMatchObject({
        project_doc_max_bytes: 0, 'features.memories': false, 'skills.include_instructions': false,
      });
      expect(raw.codexConfigOverrides.mcp_servers.other).toEqual({ enabled: false });
      expect(raw.codexConfigOverrides.mcp_servers.allowed).toEqual({ default_tools_approval_mode: 'approve' });
      expect(raw.systemPrompt).not.toContain('update_session_meta');
      expect(raw.systemPrompt).not.toContain('update_session_summary');
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  // A session titled by its caller (spawn_session, an extension-owned session)
  // must not be told to name itself, or the agent's update_session_meta call
  // replaces that title. Frozen at the first turn like claude-code's decision:
  // hasBeenNamed flips when an unnamed session names itself, and the prompt is
  // re-sent every turn.
  it('tells a caller-named session not to set its name, and keeps that decision for the session', async () => {
    const startThread = vi.fn(() => ({
      id: 'thread-named',
      runStreamed: async () => ({
        events: createAsyncEventStream([{ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }]),
      }),
    }));
    vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata: {} }) as any);
    configureMcpServers({ mcpServerPort: 41001 });

    const provider = new OpenAICodexProvider(
      { apiKey: 'test-key' },
      {
        loadSdkModule: async () =>
          ({ Codex: class { startThread = startThread; resumeThread = startThread; } }) as any,
      }
    );
    await provider.initialize({ apiKey: 'test-key', model: 'openai-codex:gpt-5.5' });
    const systemPrompts: string[] = [];
    provider.on('promptAdditions', (payload: { systemPromptAddition: string }) => {
      systemPrompts.push(payload.systemPromptAddition);
    });

    const turns: Array<[string, boolean]> = [['named-session', true], ['named-session', false], ['fresh-session', false], ['fresh-session', true]];
    for (const [sessionId, hasBeenNamed] of turns) {
      for await (const _chunk of provider.sendMessage('go', { hasBeenNamed } as any, sessionId, [], process.cwd())) {
        // drain
      }
    }

    expect(systemPrompts).toHaveLength(4);
    expect(systemPrompts[0]).toContain('The name is assigned out-of-band: do not set name.');
    expect(systemPrompts[0]).not.toContain('Also set name:');
    expect(systemPrompts[1]).toBe(systemPrompts[0]);
    expect(systemPrompts[2]).toContain('call update_session_meta');
    expect(systemPrompts[2]).toContain('Set name once.');
    expect(systemPrompts[2]).not.toContain('The name is assigned out-of-band');
    expect(systemPrompts[3]).toBe(systemPrompts[2]);
  });
});
