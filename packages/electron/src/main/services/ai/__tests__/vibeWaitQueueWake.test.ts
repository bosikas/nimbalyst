// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import type { QueuedPrompt } from '../../PGLiteQueuedPromptsStore';
import { steerQueueWhileVibeWaits } from '../vibeWaitQueueWake';

function prompt(id: string, provenance?: NonNullable<QueuedPrompt['documentContext']>['promptProvenance']): QueuedPrompt {
  return {
    id,
    sessionId: 'vibe',
    prompt: '[Child Session Update] Done',
    status: 'pending',
    createdAt: 0,
    documentContext: { promptProvenance: provenance },
  };
}

describe('wake a native Vibe wait from the queue', () => {
  it('uses the first pending prompt while a child result is queued', async () => {
    const listPending = vi.fn(async () => [
      prompt('older-user-prompt'),
      prompt('child-result', { actor: 'agent', origin: 'child-session-update', originSessionId: 'child', messageKind: 'report' }),
    ]);
    const steer = vi.fn(async () => ({ steered: true }));
    await steerQueueWhileVibeWaits({ listPending }, 'vibe', steer);
    expect(listPending).toHaveBeenCalledWith('vibe');
    expect(steer).toHaveBeenCalledExactlyOnceWith('older-user-prompt');
  });

  it('does not wake for text that resembles a child result or an incomplete provenance record', async () => {
    const listPending = vi.fn(async () => [
      prompt('text'),
      prompt('missing-origin', { actor: 'agent', origin: 'child-session-update', messageKind: 'report' }),
      prompt('in-progress', { actor: 'agent', origin: 'session-orchestration', originSessionId: 'child', messageKind: 'status' }),
    ]);
    const steer = vi.fn(async () => ({ steered: true }));
    await steerQueueWhileVibeWaits({ listPending }, 'vibe', steer);
    expect(steer).not.toHaveBeenCalled();
  });
});
