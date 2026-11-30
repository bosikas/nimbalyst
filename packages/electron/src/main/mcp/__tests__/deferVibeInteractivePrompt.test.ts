import { beforeEach, expect, it, vi } from 'vitest';
import { broadcastMessageLogged } from '../../services/ai/claudeCliUserPromptLog';
import { setSessionPendingPrompt } from '../../services/ai/pendingPromptPersistence';
import { deferVibeInteractivePrompt } from '../tools/deferVibeInteractivePrompt';
import { persistInteractivePromptToolUse } from '../tools/interactivePromptTranscript';

vi.mock('../../services/ai/claudeCliUserPromptLog', () => ({ broadcastMessageLogged: vi.fn() }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: vi.fn() }));
vi.mock('../tools/interactivePromptTranscript', () => ({ persistInteractivePromptToolUse: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const question = {
  toolName: 'AskUserQuestion' as const,
  sessionId: 'vibe-session',
  input: { questions: [{ question: 'Continue?' }] },
  workspacePath: '/workspace',
};

it('saves the widget and acknowledges the MCP call without waiting for an answer', async () => {
  const result = await deferVibeInteractivePrompt(question);
  expect(result).toMatchObject({ isError: false, content: [{ text: expect.stringContaining('End this turn now') }] });
  expect(persistInteractivePromptToolUse).toHaveBeenCalledWith(expect.objectContaining({
    toolUseId: expect.stringMatching(/^vibe-input-/), source: 'mistral-vibe', requireDurable: true, input: question.input,
  }));
  expect(setSessionPendingPrompt).toHaveBeenCalledWith(question.sessionId, true, 'decision');
  expect(broadcastMessageLogged).toHaveBeenCalledWith(question.sessionId, question.workspacePath);
});

it('returns a tool error if it could not save a durable widget', async () => {
  vi.mocked(persistInteractivePromptToolUse).mockRejectedValueOnce(new Error('database closed'));
  expect(await deferVibeInteractivePrompt(question)).toMatchObject({ isError: true });
  expect(setSessionPendingPrompt).not.toHaveBeenCalled();
  expect(broadcastMessageLogged).not.toHaveBeenCalled();
});
