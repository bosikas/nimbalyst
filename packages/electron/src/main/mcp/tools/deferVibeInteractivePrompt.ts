import { randomUUID } from 'node:crypto';
import { broadcastMessageLogged } from '../../services/ai/claudeCliUserPromptLog';
import { setSessionPendingPrompt } from '../../services/ai/pendingPromptPersistence';
import { persistInteractivePromptToolUse } from './interactivePromptTranscript';

/**
 * Vibe puts a fixed deadline on MCP calls. The host owns the question card and
 * delivers its answer in a follow-up turn, even after the original call exits.
 */
export async function deferVibeInteractivePrompt(args: {
  sessionId: string;
  toolName: 'AskUserQuestion' | 'PromptForUserInput';
  input: unknown;
  workspacePath: string;
}) {
  const toolUseId = `vibe-input-${randomUUID()}`;
  try {
    await persistInteractivePromptToolUse({ ...args, toolUseId, source: 'mistral-vibe', requireDurable: true });
  } catch {
    return {
      content: [{ type: 'text', text: 'Nimbalyst could not save the question. No question is waiting for an answer.' }],
      isError: true,
    };
  }
  void setSessionPendingPrompt(args.sessionId, true, 'decision');
  broadcastMessageLogged(args.sessionId, args.workspacePath);
  return {
    content: [{
      type: 'text',
      text: `Nimbalyst saved question ${toolUseId} and is waiting for the user. End this turn now. Nimbalyst will resume this session with the answer. Do not retry the question or use a wait tool.`,
    }],
    isError: false,
  };
}
