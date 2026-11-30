import { describe, expect, it, vi } from 'vitest';
import { SettingsWriteQueue, type SettingsWrites } from '../settingsWriteQueue';

describe('settings persistence queue', () => {
  it('coalesces updates and exposes pending values while a write is in flight', async () => {
    let finish!: () => void;
    const write = vi.fn<(batch: SettingsWrites) => Promise<void>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(undefined);
    const queue = new SettingsWriteQueue(write);

    queue.set('workspace.json', 'one', 'old');
    queue.set('workspace.json', 'one', 'new');
    const flushed = queue.flush();
    expect(write).toHaveBeenCalledWith(new Map([['workspace.json', { one: 'new' }]]));
    queue.set('workspace.json', 'two', 'next');
    expect(queue.pendingEntries('workspace.json')).toEqual({ one: 'new', two: 'next' });

    finish();
    await flushed;
    expect(write).toHaveBeenLastCalledWith(new Map([['workspace.json', { two: 'next' }]]));
    expect(queue.pendingEntries('workspace.json')).toEqual({});
  });

  it('retains failed values and lets newer updates win when it retries', async () => {
    const write = vi.fn<(batch: SettingsWrites) => Promise<void>>()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue(undefined);
    const queue = new SettingsWriteQueue(write);
    queue.set('workspace.json', 'one', 1);
    queue.set('workspace.json', 'two', 2);
    await expect(queue.flush()).rejects.toThrow('disk full');
    queue.set('workspace.json', 'two', 3);
    await queue.flush();
    expect(write).toHaveBeenLastCalledWith(new Map([['workspace.json', { one: 1, two: 3 }]]));
  });
});
