// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { steerQueuedPrompt } from '../steerQueuedPrompt';

it.each(['unavailable', 'unsupported'] as const)('leaves a follow-up pending when steering is %s', async outcome => {
  const prompt = { id: 'queued' };
  const store = {
    claimForSteering: vi.fn().mockResolvedValue(prompt),
    settleSteering: vi.fn().mockResolvedValue(true),
  };
  expect(await steerQueuedPrompt(store, 'session', 'queued', async () => outcome)).toBe(outcome);
  expect(store.settleSteering).toHaveBeenCalledExactlyOnceWith(prompt, 'pending');
});
