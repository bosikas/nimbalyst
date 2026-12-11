// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getPath, pauseRename } = vi.hoisted(() => ({
  getPath: vi.fn(),
  pauseRename: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath } }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await pauseRename();
      return actual.rename(...args);
    },
  };
});

const now = Date.parse('2026-12-11T12:00:00Z');
const sample = { meter: 'claude:weekly', label: 'Weekly', utilization: 30, resetsAt: '2026-12-13T12:00:00Z' };
const codexSample = { ...sample, meter: 'codex:codex:weekly' };
let directory: string;

beforeEach(async () => {
  vi.resetModules();
  pauseRename.mockReset();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nim-usage-history-'));
  getPath.mockReturnValue(directory);
});

afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

describe('weekly usage history persistence', () => {
  it('leaves the event loop responsive during a slow write and serializes both providers', async () => {
    const { usageHistoryStore } = await import('../UsageHistoryStore');
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    pauseRename.mockReturnValueOnce(paused);
    const claude = usageHistoryStore.record('claude', [sample], now);
    expect(claude).toBeInstanceOf(Promise);
    try {
      await vi.waitFor(() => expect(pauseRename).toHaveBeenCalledTimes(1));
      const codex = usageHistoryStore.record('codex', [codexSample], now);
      await new Promise(resolve => setImmediate(resolve));
      expect(pauseRename).toHaveBeenCalledTimes(1);
      release();
      expect(await claude).toMatchObject([{ meter: sample.meter }]);
      expect(await codex).toMatchObject([{ meter: codexSample.meter }]);
      const saved = JSON.parse(await fs.readFile(path.join(directory, 'usage-history.json'), 'utf8'));
      expect(saved.weeks.map((week: { meter: string }) => week.meter)).toEqual([sample.meter, codexSample.meter]);
    } finally {
      release();
      await claude;
    }
  });

  it('keeps the existing record after a failed write and accepts the next refresh', async () => {
    const { usageHistoryStore } = await import('../UsageHistoryStore');
    const file = path.join(directory, 'usage-history.json');
    const existing = { ...sample, lastSeenAt: now, points: [[now, sample.utilization]] };
    await fs.writeFile(file, JSON.stringify({ weeks: [existing] }), { mode: 0o600 });
    pauseRename.mockRejectedValueOnce(new Error('disk write interrupted'));
    await expect(usageHistoryStore.record('codex', [codexSample], now)).rejects.toThrow('disk write interrupted');
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ weeks: [existing] });
    expect(await fs.readdir(directory)).toEqual(['usage-history.json']);
    await expect(usageHistoryStore.record('codex', [codexSample], now)).resolves.toMatchObject([{ meter: codexSample.meter }]);
    await expect(usageHistoryStore.record('claude', [], now)).resolves.toEqual([existing]);
  });

  it('preserves unreadable history and resumes recording once the file is repaired', async () => {
    const { usageHistoryStore } = await import('../UsageHistoryStore');
    const file = path.join(directory, 'usage-history.json');
    await fs.writeFile(file, '{"weeks":[', { mode: 0o600 });
    await expect(usageHistoryStore.record('claude', [sample], now)).rejects.toThrow(SyntaxError);
    expect(await fs.readFile(file, 'utf8')).toBe('{"weeks":[');
    expect(pauseRename).not.toHaveBeenCalled();

    await fs.writeFile(file, '{}');
    await expect(usageHistoryStore.record('claude', [sample], now)).resolves.toMatchObject([{ meter: sample.meter }]);
  });
});
