import { randomUUID } from 'node:crypto';
import { chmod, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import {
  recordUsageWeekSamples,
  type UsageWeekRecord,
  type UsageWeekSample,
} from '../../shared/usageHistory';

async function readHistory(file: string): Promise<{ weeks: UsageWeekRecord[]; mode?: number }> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe usage history file');
    const mode = stat.mode & 0o600;
    if ((stat.mode & 0o7777) !== mode) await chmod(file, mode);
    const history = JSON.parse(await readFile(file, 'utf8'));
    if (history && typeof history === 'object' && !Array.isArray(history) && Object.keys(history).length === 0) {
      return { weeks: [], mode };
    }
    if (!Array.isArray(history?.weeks)) throw new Error('Invalid usage history file');
    return { weeks: history.weeks, mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { weeks: [] };
    // Keep an unreadable history intact so a later refresh can retry the read.
    throw error;
  }
}

async function writeHistory(file: string, weeks: UsageWeekRecord[]): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify({ weeks }, null, '\t'), { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Persists weekly usage-meter readings so past weeks survive restarts.
 * Kept forever; one small record per meter per week.
 */
class UsageHistoryStore {
  private pending = Promise.resolve();

  /** Records the samples and returns this provider's history (meters starting with `${provider}:`). */
  record(provider: 'claude' | 'codex' | 'opencode', samples: UsageWeekSample[], now = Date.now()): Promise<UsageWeekRecord[]> {
    // Both providers share a file. Serialize read-modify-write without blocking the main process.
    const result = this.pending.then(async () => {
      const file = path.join(app.getPath('userData'), 'usage-history.json');
      const { weeks, mode } = await readHistory(file);
      const updated = samples.length ? recordUsageWeekSamples(weeks, samples, now) : weeks;
      if (updated !== weeks) {
        if (process.platform !== 'win32' && mode !== undefined && mode !== 0o600) {
          throw new Error('Usage history file is owner read-only');
        }
        await writeHistory(file, updated);
      }
      return updated.filter(week => week.meter.startsWith(`${provider}:`));
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }
}

export const usageHistoryStore = new UsageHistoryStore();
