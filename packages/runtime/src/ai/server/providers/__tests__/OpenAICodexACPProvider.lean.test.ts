// @vitest-environment node
/**
 * Lean extension-owned sessions on Codex ACP: worker guidance, MCP allowlist
 * (passed servers and config.toml servers), memories off, no skill listing,
 * and Codex's read-only mode.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OpenAICodexACPProvider } from '../OpenAICodexACPProvider';
import { BaseAgentProvider } from '../BaseAgentProvider';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';

describe('OpenAICodexACPProvider lean worker options', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('launches with memories, skill listing and non-allowlisted config servers off, in read-only mode', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'codex-acp-lean-'));
    try {
      await writeFile(path.join(home, 'config.toml'), '[mcp_servers.allowed]\ncommand = "a"\n[mcp_servers.other]\ncommand = "b"\n');
      vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata: {
        skipDefaultInstructions: true, codexSourceHome: home, guidanceProfile: 'worker',
        mcpServerAllowlist: ['allowed'], startupSkills: ['pr-review'], codexPermissions: 'read-only', generateSummary: false,
      } }) as any);
      BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
      BaseAgentProvider.setPermissionPatternSaver(async () => {});
      BaseAgentProvider.setPermissionPatternChecker(async () => false);
      const createSession = vi.fn().mockRejectedValue(new Error('captured options'));
      const withLaunchSettings = vi.fn(() => ({ createSession, resumeSession: createSession }));
      const provider = new OpenAICodexACPProvider({}, { protocol: { withLaunchSettings, createSession } as any });
      await provider.initialize({ apiKey: 'test', model: 'openai-codex-acp:gpt-5.5' });
      for await (const _event of provider.sendMessage('inspect', undefined, 'lean-acp', [], process.cwd())) { /* drain */ }

      const [config] = withLaunchSettings.mock.calls[0] as unknown as [Record<string, unknown>];
      expect(config).toMatchObject({
        project_doc_max_bytes: 0, 'features.memories': false, 'skills.include_instructions': false,
        'mcp_servers.other.enabled': false,
      });
      expect(config).not.toHaveProperty('mcp_servers.allowed.enabled');
      const [options] = createSession.mock.calls[0];
      expect(options.permissionMode).toBe('read-only');
      expect(options.raw.systemPrompt).not.toContain('update_session_summary');
    } finally {
      BaseAgentProvider.setTrustChecker(null as any);
      await rm(home, { recursive: true, force: true });
    }
  });

  it('persists provider session ID before turn 1 runs even if the turn errors', async () => {
    vi.spyOn(AISessionsRepository, 'get').mockResolvedValue(null);
    BaseAgentProvider.setTrustChecker(() => ({ trusted: true, mode: 'allow-all' as any }));
    BaseAgentProvider.setPermissionPatternSaver(async () => {});
    BaseAgentProvider.setPermissionPatternChecker(async () => false);
    const protocol = {
      createSession: vi.fn().mockResolvedValue({ id: 'codex-acp-1', platform: 'openai-codex-acp' }),
      resumeSession: vi.fn(),
      sendMessage: vi.fn().mockImplementation(async function* () {
        throw new Error('turn 1 failed');
      }),
    };
    try {
      const provider = new OpenAICodexACPProvider({}, { protocol: protocol as any });
      const received = vi.fn();
      provider.on('session:providerSessionReceived', received);
      await provider.initialize({ apiKey: 'test', model: 'openai-codex-acp:gpt-5.5' });

      const chunks = [];
      for await (const chunk of provider.sendMessage('hello', undefined, 'codex-err', [], process.cwd())) {
        chunks.push(chunk);
      }

      expect(chunks.some((c) => c.type === 'error')).toBe(true);
      expect(provider.getProviderSessionData('codex-err').providerSessionId).toBe('codex-acp-1');
      expect(received).toHaveBeenCalledWith({
        sessionId: 'codex-err',
        providerSessionId: 'codex-acp-1',
      });
    } finally {
      BaseAgentProvider.setTrustChecker(null as any);
    }
  });
});
