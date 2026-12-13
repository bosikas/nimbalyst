// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ session: null as any, snapshot: null as any, recorded: null as any, reads: [] as any[], writes: [] as any[] }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({ AISessionsRepository: { get: async () => state.session } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AgentMessagesRepository', () => ({
  AgentMessagesRepository: { create: async (row: unknown) => { state.writes.push(row); } },
}));
vi.mock('@nimbalyst/runtime/ai/server/providers/codex/codexContextInspection', () => ({
  readCodexContext: () => state.snapshot,
  readCodexPreparedGuidance: () => 'Private prepared Codex guidance',
  readCodexContextEvidence: () => ({ compactions: [], observedTools: [], omittedToolCalls: 0 }),
}));
vi.mock('../codexRolloutStartup', () => ({ readCodexRecordedStartup: async (...args: any[]) => { state.reads.push(args); if (state.recorded instanceof Error) throw state.recorded; return state.recorded; } }));
vi.mock('../../utils/workspaceIdentity', () => ({ sameWorkspaceIdentity: (a: string, b: string) => a === b }));
vi.mock('../toolBudgetService', () => ({ getToolBudgetSnapshot: async () => ({ groups: [{ schemaBytes: 1234, estTokens: 300, inclusionReason: 'Configured discovery' }] }) }));
import { getSessionContextInspection } from '../sessionContextInspection';
import { captureClaudeContextReport } from '../claudeContextReport';
import { recordObservedClaudeCliRequest, recordPreparedClaudeCliLaunch } from '../claudeCliContextEvidence';
import { recordVibePreparedContext } from '@nimbalyst/runtime/ai/server/providers/vibeContextInspection';
import { recordAntigravityPreparedContext } from '@nimbalyst/runtime/ai/server/providers/antigravityContextInspection';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'node:zlib';
beforeEach(() => {
  state.session = { workspacePath: '/project', metadata: JSON.stringify({ tokenUsage: { currentContext: { tokens: 7123, contextWindow: 100000 } } }) };
  state.snapshot = null;
  state.recorded = null;
  state.reads = [];
  state.writes = [];
});
describe('context inspection boundary', () => {
  it.each(['plain', 'gzip', 'inline'])('returns Vibe context and scopes recorded text to the inspector (%s checkpoint)', async (format) => {
    const sessionId = `vibe-${format}`;
    const providerSessionId = 'c9187458-2f50-619d-9659-3e378bc79028';
    state.session = {
      ...state.session, provider: 'mistral-vibe', providerSessionId, model: 'mistral-vibe:zai-glm-5-3',
      metadata: { ...JSON.parse(state.session.metadata), skipDefaultInstructions: true },
    };
    const vibeHome = mkdtempSync(join(tmpdir(), 'vibe-context-'));
    vi.stubEnv('VIBE_HOME', vibeHome);
    recordVibePreparedContext({ id: providerSessionId, platform: 'mistral-vibe-acp', deliveredMcpServerCount: 2, appliedModel: 'mistral-vibe:zai-glm-5-3' },
      { sessionId, content: 'Latest prompt' }, 'Private prompt instructions', 1);
    try {
      const directory = join(vibeHome, 'logs', 'session', 'unified', providerSessionId);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'context-breakdown.json'), JSON.stringify({
        system: 1200, tools: 34, skills: 0, conversation: 8100, unrelated: 'ignored',
      }));
      const generation = join(directory, 'generations', '0000000000000187');
      const chunks = join(directory, 'chunks');
      mkdirSync(generation, { recursive: true });
      mkdirSync(chunks, { recursive: true });
      const digest = 'a'.repeat(64);
      writeFileSync(join(generation, 'manifest.json'), JSON.stringify({
        session_id: providerSessionId, checkpoint: format === 'inline' ? { path: 'checkpoint.json' } : { chunks: [digest] },
      }));
      writeFileSync(join(generation, 'runtime-state.json'), JSON.stringify({
        session_id: providerSessionId, core_system_instructions: 'Vibe defaults\nAGENTS.md: keep é as written.',
        session_metadata: { active_model: 'mistral-large-4-0' },
      }));
      const messages = [
        { turn_index: 0, source: 'instructions', message: { role: 'developer',
          content: [{ type: 'text', text: 'Recorded project instructions\n' }] } },
        { turn_index: 0, source: 'history', message: { role: 'user', content: [
          { type: 'text', text: 'Find easy GP tasks' },
          { type: 'resource', resource: { uri: 'nimbalyst://system-instructions', text: 'Original Nimbalyst instructions\n' } },
        ] } },
        { turn_index: 0, source: 'history', message: { role: 'assistant', content: [
          { type: 'text', text: 'Checking the project' },
          { type: 'tool_call', name: 'read_file', arguments: { raw: '{"path":"AGENTS.md"}' } },
        ] } },
        { turn_index: 0, source: 'history', message: { role: 'tool', name: 'read_file',
          content: [{ type: 'text', text: 'Recorded tool result' }] } },
        { turn_index: 1, source: 'history', message: { role: 'user',
          content: [{ type: 'text', text: 'Later prompt' }] } },
      ];
      if (format === 'inline') {
        writeFileSync(join(generation, 'checkpoint.json'), JSON.stringify({ context: { messages } }));
      } else if (format === 'gzip') {
        writeFileSync(join(chunks, digest + '.json.gz'), gzipSync(JSON.stringify(messages)));
      } else {
        writeFileSync(join(chunks, digest + '.json'), JSON.stringify(messages));
      }
      const local = await getSessionContextInspection(sessionId, '/project', { audience: 'desktop' });
      expect(local).toMatchObject({
        nativeUsage: { value: { currentContext: { tokens: 7123 } } },
        selection: { model: 'mistral-vibe:zai-glm-5-3' },
        preparedRequest: {
          categories: [{ name: 'Nimbalyst guidance', bytes: 27 }, { name: 'User input and document additions', bytes: 13 }],
          configuredMcpServers: 2,
          attachments: 1,
        },
        vibe: {
          groups: [
            { name: 'System instructions', characters: 1200 },
            { name: 'Tool definitions', characters: 34 },
            { name: 'Skills', characters: 0 },
            { name: 'Conversation', characters: 8100 },
          ],
          instructions: 'Private prompt instructions',
          acceptedModel: 'mistral-vibe:zai-glm-5-3',
        },
        recordedStartup: { report: {
          provider: 'mistral-vibe',
          session: { model: 'mistral-large-4-0' },
          boundaryLine: 2,
          messages: [
            { role: 'developer', text: 'Recorded project instructions\n' },
            { role: 'user', text: 'Find easy GP tasks\nOriginal Nimbalyst instructions\n',
              kinds: ['user.text', 'Nimbalyst instructions (ACP resource)'] },
          ],
          snapshots: [{ name: 'Saved Vibe system instructions', text: 'Vibe defaults\nAGENTS.md: keep é as written.' }],
        }, conversation: { messages: [
          { role: 'assistant', text: 'Checking the project\nread_file({"path":"AGENTS.md"})' },
          { role: 'tool', text: 'Recorded tool result', kinds: ['read_file', 'text'] },
          { role: 'user', text: 'Later prompt' },
        ] } },
      });
      const browser = await getSessionContextInspection(sessionId, '/project', { audience: 'browser' });
      expect(browser).toMatchObject({ instructionSelection: { skipDefaultInstructions: true } });
      expect(browser).not.toHaveProperty('recordedStartup');
      expect(JSON.stringify(browser)).not.toContain('Private prompt instructions');
      expect(JSON.stringify(browser)).not.toContain('Recorded project instructions');
      await expect(getSessionContextInspection('restored-vibe', '/project', { audience: 'browser' })).resolves.toMatchObject({
        selection: { model: 'mistral-vibe:zai-glm-5-3' },
        vibe: { acceptedModel: null },
      });
      expect(state.writes[0]).toMatchObject({ hidden: true, searchable: false, content: expect.stringContaining('nimbalyst_vibe_model_ack') });
      expect(JSON.stringify(state.writes)).not.toContain('Private prompt instructions');
      claude.rows.vibe = { content: JSON.stringify({ type: 'nimbalyst_vibe_model_ack', sessionId: providerSessionId, model: 'mistral-vibe:zai-glm-5-3' }) };
      await expect(getSessionContextInspection('restored-vibe', '/project', { audience: 'desktop' })).resolves.toMatchObject({
        preparedRequest: null, recordedStartup: 'recordedStartup' in local && local.recordedStartup,
        vibe: { acceptedModel: 'mistral-vibe:zai-glm-5-3' },
      });
      delete claude.rows.vibe;
      const agentReport = await getSessionContextInspection(sessionId, '/project');
      expect(agentReport).not.toHaveProperty('recordedStartup');
      expect(JSON.stringify(agentReport)).not.toContain('Private prompt instructions');
      await expect(getSessionContextInspection(sessionId, '/other')).rejects.toThrow('not in this workspace');
    } finally {
      vi.unstubAllEnvs();
      rmSync(vibeHome, { recursive: true, force: true });
    }
  });

  it('returns Antigravity CLI prepared context and scopes guidance text to desktop', async () => {
    const sessionId = 'agy-inspect';
    const providerSessionId = 'agy-native-1';
    state.session = {
      ...state.session,
      provider: 'antigravity-acp',
      providerSessionId,
      model: 'antigravity-acp:gemini-4-neon',
    };
    recordAntigravityPreparedContext(
      { id: providerSessionId, platform: 'antigravity-acp', deliveredMcpServerCount: 4, appliedModel: 'antigravity-acp:gemini-4-neon' },
      { sessionId, content: 'Inspect this' },
      'Private Antigravity system prompt',
      1,
      true,
    );
    const desktop = await getSessionContextInspection(sessionId, '/project', { audience: 'desktop' });
    expect(desktop).toMatchObject({
      preparedRequest: {
        configuredMcpServers: 4,
        attachments: 1,
        categories: [
          expect.objectContaining({
            name: 'Nimbalyst guidance',
            reason: expect.stringContaining('_meta.antigravity.systemPrompt.append'),
          }),
          expect.objectContaining({ name: 'User input and document additions' }),
        ],
      },
      preparedGuidance: 'Private Antigravity system prompt',
    });
    const browser = await getSessionContextInspection(sessionId, '/project', { audience: 'browser' });
    expect(browser).not.toHaveProperty('preparedGuidance');
    expect(JSON.stringify(browser)).not.toContain('Private Antigravity system prompt');
  });

  it('keeps recorded startup text out of the agent-facing provenance report', async () => {
    state.session = { ...state.session, provider: 'openai-codex', providerSessionId: 'native-thread' };
    state.recorded = { messages: [{ text: 'Private startup text' }] };

    const report = (await getSessionContextInspection('s', '/project')) as any;

    expect(report.nativeUsage.value.currentContext.tokens).toBe(7123);
    expect(report).not.toHaveProperty('recordedStartup');
    expect(state.reads).toEqual([]);
  });

  it('keeps provider-reported values separate from estimates and labels unavailable native content', async () => {
    const report = (await getSessionContextInspection('s', '/project')) as any;
    expect(report.nativeUsage.value.currentContext.tokens).toBe(7123);
    expect(report.preparedRequest).toBeNull();
    expect(report.unavailable).toContain('unavailable');
    expect(report.toolDefinitions.groups[0].schemaBytes).toBe(1234);
    expect(report).not.toHaveProperty('nativeTokenCategories');
  });
  it('rejects sessions outside the active workspace before returning diagnostics', async () => {
    await expect(getSessionContextInspection('s', '/other')).rejects.toThrow(/workspace/);
  });
  it('reads recorded native startup only for a Codex thread and reports a missing rollout honestly', async () => {
    const inspectStartup = async () => ((await getSessionContextInspection('s', '/project', { audience: 'desktop' })) as any).recordedStartup;
    expect(await inspectStartup()).toEqual({ report: null, status: expect.stringContaining('Not a Codex session') });
    state.session = { ...state.session, provider: 'openai-codex', providerSessionId: 'thread-1' };
    expect(await inspectStartup()).toEqual({ report: null, status: expect.stringContaining('No local Codex rollout') });
    state.recorded = { messages: [], snapshots: [], boundaryLine: 3 };
    expect((await inspectStartup())?.report).toBe(state.recorded);
    expect(state.reads.at(-1)?.[0]).toBe('thread-1');
    state.recorded = new Error('Startup prefix exceeds 4 MB');
    expect(await inspectStartup()).toEqual({ report: null, status: expect.stringContaining('exceeds 4 MB') });
  });
});

const claude = vi.hoisted(() => ({ rows: {} as Record<string, any>, live: undefined as any, userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => claude.userData } }));
vi.mock('../../database/initialize', () => ({
  getDatabase: () => ({
    query: async (sql: string) => {
      const kind = sql.includes('"prompt"') ? 'request'
        : sql.includes('"subtype":"init"') ? 'startup'
        : sql.includes('nimbalyst_vibe_model_ack') ? 'vibe'
        : sql.includes('nimbalyst_claude_cli_request') ? 'cli'
        : sql.includes('"type":"assistant"') ? 'response' : 'report';
      return { rows: claude.rows[kind] ? [claude.rows[kind]] : [] };
    },
  }),
}));
vi.mock('@nimbalyst/runtime/ai/server/ProviderFactory', () => ({
  ProviderFactory: { getProvider: () => claude.live === undefined ? undefined : { getLiveContextUsage: async () => claude.live } },
}));

const contextReport = (memoryPath: string) => ({
  categories: [{ name: 'Memory files', tokens: 900, kind: 'used' }],
  totalTokens: 50000, maxTokens: 1000000, model: 'claude-opus', gridRows: [[{ color: 'blue', isFilled: true }]],
  memoryFiles: [{ path: memoryPath, type: 'Project', tokens: 900 }],
  mcpTools: [{ name: 'tracker_list', serverName: 'trackers', tokens: 300, isLoaded: false }],
  systemPromptSections: [{ name: 'Tool guidance', tokens: 100 }, { name: 'Environment', tokens: 400 }],
  agents: [], isAutoCompactEnabled: true, autoCompactThreshold: 800000,
  apiUsage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 },
});

describe('Claude context inspection', () => {
  beforeEach(() => {
    claude.userData = mkdtempSync(join(tmpdir(), 'ctx-inspect-'));
    state.session = { ...state.session, provider: 'claude-code' };
    claude.live = undefined;
    claude.rows = {
      request: {
        content: JSON.stringify({ prompt: 'Fix it\n<active-document>a.md</active-document>', options: {
          model: 'claude-opus', permissionMode: 'default', settingSources: ['user', 'project', 'local'], mcpServers: ['nimbalyst'],
          systemPrompt: { type: 'preset', preset: 'claude_code', append: '<scope>Workspace guidance</scope>' },
        } }),
        // SQLite returns metadata as a string; PGLite as an object.
        metadata: JSON.stringify({ attachments: [{ filename: 'shot.png', data: 'base64' }] }),
        created_at: '2026-11-19T20:00:00.000Z',
      },
      startup: {
        content: JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus', tools: ['Read', 'Bash'], output_style: 'default', apiKeySource: 'none',
          mcp_servers: [{ name: 'nimbalyst', status: 'connected' }], plugins: [{ name: 'dev-kit', path: '/plugins/dev-kit' }], skills: ['commit'], slash_commands: ['commit'] }),
        created_at: new Date('2026-11-19T19:00:00.000Z'),
      },
      report: { content: JSON.stringify({ type: 'assistant', context_usage: contextReport('/p/CLAUDE.md') }), created_at: '2026-11-19T20:01:00.000Z' },
    };
  });

  it('reads the last request, startup frame and stored /context report, keeping raw text out of the agent-facing report', async () => {
    const agentFacing = (await getSessionContextInspection('s', '/project')) as any;
    expect(agentFacing.claude.lastRequest).not.toHaveProperty('prompt');
    expect(agentFacing.claude.lastRequest).not.toHaveProperty('systemPromptAppend');
    expect(JSON.stringify(agentFacing)).not.toContain('Workspace guidance');
    expect(agentFacing.claude.lastRequest.attachments).toEqual(['shot.png']);
    expect(agentFacing.claude.lastRequest.settingSources).toEqual(['user', 'project', 'local']);
    expect(agentFacing.claude.startup.tools).toEqual(['Read', 'Bash']);
    expect(agentFacing.claude.startup.recordedAt).toBe('2026-11-19T19:00:00.000Z');
    expect(agentFacing.claude.startup.plugins).toEqual([{ name: 'dev-kit', path: '/plugins/dev-kit' }]);
    expect(agentFacing.claude.contextReport.source).toBe('stored');
    expect(agentFacing.claude.contextReport.memoryFiles).toEqual([{ path: '/p/CLAUDE.md', type: 'Project', tokens: 900 }]);
    expect(agentFacing.claude.contextReport.mcpTools[0].isLoaded).toBe(false);
    expect(agentFacing.claude.contextReport.systemPromptSections.map((s: any) => s.name)).toEqual(['Environment', 'Tool guidance']);
    expect(agentFacing.claude.contextReport.apiUsage).toEqual({ inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 30, cacheReadInputTokens: 40 });
    expect(agentFacing).not.toHaveProperty('preparedRequest');

    const local = (await getSessionContextInspection('s', '/project', { audience: 'desktop' })) as any;
    expect(local.claude.lastRequest.systemPromptAppend).toBe('<scope>Workspace guidance</scope>');
    expect(local.claude.lastRequest.prompt).toContain('<active-document>a.md</active-document>');
    const browser = await getSessionContextInspection('s', '/project', { audience: 'browser' });
    expect(JSON.stringify(browser)).not.toContain('Workspace guidance');
    expect(JSON.stringify(browser)).not.toContain('/p/CLAUDE.md');
  });

  it('separates CLI launch, observed request and response, with text confined to local inspection', async () => {
    state.session = { ...state.session, provider: 'claude-code-cli', model: 'claude-code-cli:opus', metadata: { effortLevel: 'max' } };
    claude.rows.startup = undefined;
    claude.rows.response = { content: JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-real' } }) };
    recordPreparedClaudeCliLaunch('cli', ['--model', 'opus', '--resume', 'native', '--append-system-prompt', 'Private app append'], 'max', true);
    recordObservedClaudeCliRequest('cli', {
      model: 'claude-opus-request', output_config: { effort: 'high' },
      system: [{ type: 'text', text: 'Private native rules' }],
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'Private opening input' }, { type: 'tool_result', content: 'Tool result never copied' },
      ] }],
    });
    const desktop = await getSessionContextInspection('cli', '/project', { audience: 'desktop' });
    expect(desktop).toMatchObject({
      selection: { model: 'claude-code-cli:opus', effort: 'max' },
      claude: {
        lastRequest: null, startup: null, responseModel: 'claude-opus-real',
        cli: {
          launch: { resumed: true, model: 'opus', effort: 'max', enterpriseMcpLockdown: true, append: 'Private app append' },
          request: { model: 'claude-opus-request', effort: 'high', blocks: [
            { role: 'system', text: 'Private native rules' }, { role: 'user', text: 'Private opening input' },
          ] },
        },
      },
    });
    expect(JSON.stringify(desktop)).not.toContain('Tool result never copied');
    expect(state.writes[0]).toMatchObject({ hidden: true, searchable: false, content: expect.stringContaining('nimbalyst_claude_cli_request') });
    expect(JSON.stringify(state.writes)).not.toContain('Private');
    for (const audience of ['agent', 'browser'] as const) {
      expect(JSON.stringify(await getSessionContextInspection('cli', '/project', { audience }))).not.toContain('Private');
    }
    claude.rows.cli = { content: JSON.stringify({
      type: 'nimbalyst_claude_cli_request', recordedAt: '2026-11-19T19:00:00.000Z', model: 'claude-opus-request', effort: 'high',
      blocks: [{ role: 'system', bytes: 20, text: 'Private unexpected field' }],
    }) };
    const restored = await getSessionContextInspection('restored-cli', '/project', { audience: 'desktop' });
    expect(restored).toMatchObject({ claude: { cli: { launch: null, request: { blocks: [{ role: 'system', bytes: 20 }] } } } });
    expect(JSON.stringify(restored)).not.toContain('Private');
  });

  it('prefers a live report from a running provider and falls back to the stored one when the live call has nothing', async () => {
    claude.live = contextReport('/live/CLAUDE.md');
    let report = (await getSessionContextInspection('s', '/project')) as any;
    expect(report.claude.contextReport.source).toBe('live');
    expect(report.claude.contextReport.memoryFiles[0].path).toBe('/live/CLAUDE.md');

    claude.live = null;
    report = (await getSessionContextInspection('s', '/project')) as any;
    expect(report.claude.contextReport.source).toBe('stored');
    expect(report.claude.contextReport.memoryFiles[0].path).toBe('/p/CLAUDE.md');
  });

  it('records the breakdown after a turn so it survives the Claude process ending', async () => {
    const running = { getLiveContextUsage: async () => contextReport('/turn/CLAUDE.md') };
    expect(await captureClaudeContextReport('s', running)).toBe(true);

    // The process is gone (app restarted): the recorded report wins over the older /context row.
    const report = (await getSessionContextInspection('s', '/project')) as any;
    expect(report.claude.contextReport.source).toBe('stored');
    expect(report.claude.contextReport.memoryFiles[0].path).toBe('/turn/CLAUDE.md');
    expect(report.claude.contextReport).not.toHaveProperty('gridRows');
  });

  it('records nothing when no live breakdown is available, and refuses path-like session ids', async () => {
    expect(await captureClaudeContextReport('s', { getLiveContextUsage: async () => null })).toBe(false);
    expect(await captureClaudeContextReport('s', undefined)).toBe(false);
    expect(existsSync(join(claude.userData, 'context-reports', 's.json'))).toBe(false);
    expect(await captureClaudeContextReport('../escape', { getLiveContextUsage: async () => contextReport('/x') })).toBe(false);
    expect(existsSync(join(claude.userData, 'escape.json'))).toBe(false);
  });

  it('reports nothing rather than guessing when a session has no recorded Claude rows', async () => {
    claude.rows = {};
    const report = (await getSessionContextInspection('s', '/project')) as any;
    expect(report.claude).toEqual({ lastRequest: null, startup: null, contextReport: null, liveError: null, responseModel: null, cli: undefined });
  });
});
