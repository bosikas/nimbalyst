// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
const availability = vi.hoisted(() => ({ installed: true, signedIn: true, executablePath: '/bin/agy' as string | undefined }));

vi.mock('node:child_process', () => ({ execFile }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: vi.fn(() => []) } }));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../ai/headlessAgentAvailability', () => ({
  ensureAntigravityAvailability: vi.fn(async () => undefined),
  getCachedHeadlessAgentAvailability: vi.fn(() => availability),
}));

import { geminiUsageService, parseAgyUsage } from '../GeminiUsageService';

// Shape of `agy usage --json` from agy 1.5.23.
const agyUsage = JSON.stringify({
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-12-10T15:50:18Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-04T01:50:18Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    ] },
  ] } },
});

afterEach(() => {
  geminiUsageService.stop();
  execFile.mockReset();
  availability.installed = true;
  availability.executablePath = '/bin/agy';
});

describe('Gemini usage from the Antigravity CLI', () => {
  it('reads the Gemini 5-hour and weekly limits from agy usage', () => {
    const usage = parseAgyUsage(agyUsage, 1000);
    expect(usage.fiveHour.utilization).toBeCloseTo(75);
    expect(usage.fiveHour.resetsAt).toBe('2026-12-04T01:50:18Z');
    expect(usage.sevenDay.utilization).toBeCloseTo(4);
    expect(usage.sevenDay.resetsAt).toBe('2026-12-10T15:50:18Z');
    expect(usage).toMatchObject({ limitsAvailable: true, available: true, lastUpdated: 1000 });
  });

  it('treats an unused window reset at the epoch as no reset time and rejects a reply without Gemini limits', () => {
    const unused = JSON.stringify({ command: { data: { groups: [
      { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
    ] } } });
    expect(parseAgyUsage(unused).fiveHour).toEqual({ utilization: 0, resetsAt: null });
    expect(() => parseAgyUsage(JSON.stringify({ command: { data: { groups: [] } } }))).toThrow('no Gemini limits');
  });

  it('runs agy usage --json on refresh, and hides the chip without the CLI', async () => {
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, agyUsage, ''));
    const usage = await geminiUsageService.refresh();
    expect(execFile).toHaveBeenCalledWith('/bin/agy', ['usage', '--json'], expect.anything(), expect.any(Function));
    expect(usage?.fiveHour.utilization).toBeCloseTo(75);

    availability.installed = false;
    availability.executablePath = undefined;
    expect(await geminiUsageService.refresh()).toBeNull();
    expect(geminiUsageService.getCachedUsage()).toBeNull();
  });

  it('shows the CLI error when agy usage fails', async () => {
    execFile.mockImplementation((_file, _args, _options, callback) =>
      callback(new Error('exit 1'), '', 'Not signed in. Run agy to sign in.\n'));
    const usage = await geminiUsageService.refresh();
    expect(usage).toMatchObject({ available: false, error: 'Not signed in. Run agy to sign in.' });
  });
});
