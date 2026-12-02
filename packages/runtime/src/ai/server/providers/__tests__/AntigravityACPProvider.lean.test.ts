// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { AISessionsRepository } from '../../../../storage/repositories/AISessionsRepository';
import * as mcpServerConfig from '../../services/mcpServerConfig';
import { instructionTemplate } from '../../../instructionTemplates';
import type { DocumentContext } from '../../types';
import { AntigravityACPProvider } from '../AntigravityACPProvider';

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

  metadata = { generateSummary: false };
  const noSummary = await new TestProvider().guidance(context, 'no-summary');
  expect(noSummary).toContain('update_session_meta');
  expect(noSummary).not.toContain(instructionTemplate('session-metadata.work-summary'));
});
