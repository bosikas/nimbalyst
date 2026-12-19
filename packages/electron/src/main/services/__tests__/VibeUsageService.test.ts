// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({ readAccountUsage: vi.fn(), hasActivitySince: vi.fn() }));
const { readAccountUsage } = provider;
vi.mock('@nimbalyst/runtime/ai/server', () => ({ MistralVibeProvider: provider }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  readAccountUsage.mockReset();
  provider.hasActivitySince.mockReset();
});

it('skips idle probes but refreshes after activity, on demand and at expiry', async () => {
  vi.useFakeTimers();
  const usage = { utilization: 23, resetsAt: null };
  readAccountUsage.mockResolvedValue(usage);
  const { readVibeUsage } = await import('../VibeUsageService');

  await readVibeUsage();
  for (let minute = 1; minute < 5; minute++) {
    vi.advanceTimersByTime(60_000);
    expect(await readVibeUsage()).toEqual(usage);
  }
  expect(readAccountUsage).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60_000);
  await readVibeUsage();
  expect(readAccountUsage).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  provider.hasActivitySince.mockReturnValue(true);
  await readVibeUsage();
  expect(readAccountUsage).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(60_000);
  await Promise.all([readVibeUsage(), readVibeUsage()]);
  expect(readAccountUsage).toHaveBeenCalledTimes(3);
  await readVibeUsage(true);
  expect(readAccountUsage).toHaveBeenCalledTimes(4);
});

it('keeps a recent allowance during a failed refresh until the grace period expires', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
  const usage = { utilization: 23.4, resetsAt: '2027-01-01T00:00:00Z' };
  readAccountUsage.mockResolvedValueOnce(usage).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));
  const { readVibeUsage } = await import('../VibeUsageService');

  expect(await readVibeUsage()).toEqual(usage);
  expect(await readVibeUsage(true)).toEqual(usage);
  expect(await readVibeUsage(true)).toEqual(usage);

  vi.advanceTimersByTime(5 * 60_000);
  readAccountUsage.mockResolvedValue(null);
  expect(await readVibeUsage()).toBeNull();
});

it('drops a cached allowance at its monthly reset', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-31T23:59:50Z'));
  const usage = { utilization: 98, resetsAt: '2027-01-01T00:00:00Z' };
  readAccountUsage.mockResolvedValueOnce(usage).mockResolvedValue(null);
  const { readVibeUsage } = await import('../VibeUsageService');

  expect(await readVibeUsage()).toEqual(usage);
  vi.advanceTimersByTime(10_000);
  expect(await readVibeUsage()).toBeNull();
});
