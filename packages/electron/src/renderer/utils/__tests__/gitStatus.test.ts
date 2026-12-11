// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createGitStatusReader, normalizeGitStatus } from '../gitStatus';

describe('normalizeGitStatus', () => {
  it('accepts the bounded status needed by the window top bar', () => {
    expect(normalizeGitStatus({
      branch: ' main ',
      hasUpstream: false,
      ahead: 2,
      behind: 1,
      hasUncommitted: true,
      ignored: 'value',
    })).toEqual({
      branch: 'main',
      hasUpstream: false,
      ahead: 2,
      behind: 1,
      hasUncommitted: true,
    });
  });

  it.each([
    null,
    {},
    { branch: '', ahead: 0, behind: 0, hasUncommitted: false },
    { branch: 'main', ahead: '0', behind: 0, hasUncommitted: false },
  ])('maps missing, non-repository, and malformed results to unavailable: %j', (value) => {
    expect(normalizeGitStatus(value)).toBeNull();
  });
});

describe('title bar status refresh', () => {
  const main = { branch: 'main', ahead: 1, behind: 0, hasUncommitted: false };

  it('keeps the branch through a read failure and retries without another watcher event', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue({ ...main, behind: 2 });
    const publish = vi.fn();
    const reader = createGitStatusReader(read, publish);
    try {
      reader.applySnapshot(main);
      await reader.refreshGitStatus();
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenLastCalledWith(main);
      await vi.advanceTimersByTimeAsync(1000);
      expect(publish).toHaveBeenLastCalledWith({ ...main, behind: 2 });
    } finally {
      reader.dispose();
      vi.useRealTimers();
    }
  });

  it('ignores late reads after a push snapshot or repository switch', async () => {
    const publish = vi.fn();
    const reader = createGitStatusReader(async () => main, publish);
    const pending = reader.refreshGitStatus();
    reader.applySnapshot({ ...main, ahead: 0 }, 3);
    reader.applySnapshot(main, 2);
    await pending;
    const last = reader.refreshGitStatus();
    reader.dispose();
    await last;
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({ ...main, ahead: 0 });
  });
});
