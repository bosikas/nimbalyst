import type { PromptProvenance } from '@nimbalyst/runtime/ai/server/types';
import type { QueuedPromptsStore } from '../PGLiteQueuedPromptsStore';

export function isChildCompletionPrompt(provenance?: PromptProvenance): boolean {
  return provenance?.actor === 'agent' && Boolean(provenance.originSessionId) && (
    (provenance.origin === 'child-session-update' && provenance.messageKind === 'report') ||
    (provenance.origin === 'session-orchestration' && provenance.messageKind === 'final')
  );
}

export async function steerQueueWhileVibeWaits(
  store: Pick<QueuedPromptsStore, 'listPending'>,
  sessionId: string,
  steer: (promptId: string) => Promise<{ steered: boolean }>,
): Promise<void> {
  const pending = await store.listPending(sessionId);
  if (!pending.some(prompt => isChildCompletionPrompt(prompt.documentContext?.promptProvenance))) return;
  // The result should wake the session without bypassing older queued input.
  await steer(pending[0].id);
}
