// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import * as mcpServerConfig from '../../services/mcpServerConfig';
import { instructionTemplate } from '../../../instructionTemplates';
import type { DocumentContext } from '../../types';
import { AntigravityACPProvider, isAntigravityLazyMcpVersion } from '../AntigravityACPProvider';

afterEach(() => { vi.restoreAllMocks(); });

it('builds a lean Antigravity CLI prompt: worker guidance, startup skills, no summary guidance', async () => {
  class TestProvider extends AntigravityACPProvider {
    guidance(context: DocumentContext, sessionId: string) {
      return this.buildSessionSystemPrompt(context, sessionId);
    }
  }
  let metadata: Record<string, unknown> = {
    sessionDirective: 'Worker brief.', guidanceProfile: 'worker', startupSkills: ['pr-review'], generateSummary: false,
  };
  vi.spyOn(AISessionsRepository, 'get').mockImplementation(async () => ({ metadata }) as any);
  vi.spyOn(mcpServerConfig, 'isInternalMcpServerEnabled').mockReturnValue(true);
  const context = { worktreePath: '/workspace/topic' } as DocumentContext;

  const lean = await new TestProvider().guidance(context, 'lean');
  expect(lean).toContain('Worker brief.');
  expect(lean).toContain('Load and follow these review skills: pr-review.');
  expect(lean).not.toContain('update_session_meta');
  expect(lean).not.toContain('AskUserQuestion');

  expect(lean).not.toContain('functions.exec');
  expect(lean).not.toContain('functions.wait');

  metadata = { generateSummary: false };
  const noSummary = await new TestProvider().guidance(context, 'no-summary');
  expect(noSummary).toContain('update_session_meta');
  expect(noSummary).toContain("Antigravity's native skill catalog");
  expect(noSummary).not.toContain('functions.exec');
  expect(noSummary).not.toContain(instructionTemplate('codex.session-summary'));
});

it('trims deferred-only MCP servers and enables lean host/core flags for Antigravity CLI', () => {
  class TestProvider extends AntigravityACPProvider {
    filter(servers: Record<string, any>, hasAllowlist: boolean) {
      return this.filterMcpServers(servers, hasAllowlist);
    }
  }
  const input = {
    nimbalyst: { type: 'http', url: 'http://127.0.0.1:9999/mcp/core?workspacePath=x' },
    'nimbalyst-host': { type: 'http', url: 'http://127.0.0.1:9999/mcp/host?workspacePath=x' },
    'nimbalyst-trackers': { type: 'http', url: 'http://127.0.0.1:9999/mcp/trackers?workspacePath=x' },
    'nimbalyst-situational': { type: 'http', url: 'http://127.0.0.1:9999/mcp/situational?workspacePath=x' },
    'nimbalyst-sessionarchive': { type: 'http', url: 'http://127.0.0.1:9999/mcp/ext/sessionarchive?workspacePath=x' },
    'context-mode': { command: 'python3', args: ['scripts/context_mode_mcp.py'] },
  };
  const filtered = new TestProvider().filter(input, false);
  expect(Object.keys(filtered)).toEqual(['nimbalyst', 'nimbalyst-host', 'context-mode']);
  expect(filtered.nimbalyst.url).toContain('coreLean=1');
  expect(filtered['nimbalyst-host'].url).toContain('hostExcludeSettings=1');
  expect(filtered['nimbalyst-host'].url).toContain('hostLean=1');

  const allowlisted = new TestProvider().filter(input, true);
  expect(Object.keys(allowlisted)).toContain('nimbalyst-trackers');
  expect(Object.keys(allowlisted)).toContain('nimbalyst-situational');
  expect(Object.keys(allowlisted)).toContain('nimbalyst-sessionarchive');
});

it('detects lazy MCP support on agy >= 1.5.26 and skips eager-era server trimming', () => {
  expect(isAntigravityLazyMcpVersion('1.5.25')).toBe(false);
  expect(isAntigravityLazyMcpVersion('1.5.26')).toBe(true);
  expect(isAntigravityLazyMcpVersion('1.5.30')).toBe(true);
  expect(isAntigravityLazyMcpVersion('2.0.0')).toBe(true);
  expect(isAntigravityLazyMcpVersion(undefined)).toBe(false);
});
