/**
 * GeminiUsageService - Tracks Gemini quota for the Google Antigravity CLI
 *
 * This service:
 * - Reads the 5-hour and weekly Gemini limits with `agy usage --json`, which
 *   answers from the account without starting a conversation or using quota
 * - Implements activity-aware polling (active when using Gemini, sleeps when idle)
 * - Broadcasts usage updates to renderer via IPC
 *
 * Mirrors CodexUsageService in structure: same poll cadence, idle sleep,
 * cached snapshot, broadcast pattern. The channel is 'gemini-usage:update'.
 */

import { execFile } from 'node:child_process';
import { BrowserWindow } from 'electron';
import { logger } from '../utils/logger';
import {
  ensureAntigravityAvailability,
  getCachedHeadlessAgentAvailability,
} from './ai/headlessAgentAvailability';

const USAGE_TIMEOUT_MS = 30_000;

export interface GeminiUsageData {
  fiveHour: {
    utilization: number; // 0-100 percentage
    resetsAt: string | null; // ISO timestamp
  };
  sevenDay: {
    utilization: number;
    resetsAt: string | null;
  };
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    balance: number | null;
  };
  tokenUsage?: {
    totalTokens: number;
    lastTokens: number | null;
  };
  limitsAvailable?: boolean;
  available?: boolean;
  lastUpdated: number; // Unix timestamp
  error?: string;
  authRequired?: boolean;
  /** True when the CLI is not installed (benign idle state, not an error). */
  notStarted?: boolean;
}

interface AgyUsageBucket {
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface AgyUsageGroup {
  name?: string;
  buckets?: AgyUsageBucket[];
}

const POLL_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes before going to sleep

function bucketUsage(bucket: AgyUsageBucket | undefined): { utilization: number; resetsAt: string | null } | undefined {
  if (!bucket || typeof bucket.remaining_fraction !== 'number') return undefined;
  const utilization = Math.max(0, Math.min(100, (1 - bucket.remaining_fraction) * 100));
  // agy reports the Unix epoch when a window has never been used.
  const reset = bucket.reset_time && !bucket.reset_time.startsWith('1970-') ? bucket.reset_time : null;
  return { utilization, resetsAt: reset };
}

/**
 * Map `agy usage --json` onto the chip's shape: the Gemini group's 5-hour
 * window drives the ring, its weekly window the second row.
 */
export function parseAgyUsage(stdout: string, now = Date.now()): GeminiUsageData {
  const parsed = JSON.parse(stdout) as { status?: string; command?: { data?: { groups?: AgyUsageGroup[] } } };
  const groups = parsed.command?.data?.groups ?? [];
  const gemini = groups.find((group) => /gemini/i.test(group.name ?? ''));
  const fiveHour = bucketUsage(gemini?.buckets?.find((bucket) => bucket.window === '5h'));
  const weekly = bucketUsage(gemini?.buckets?.find((bucket) => bucket.window === 'weekly'));
  if (!fiveHour && !weekly) {
    throw new Error('Google Antigravity CLI reported no Gemini limits.');
  }
  return {
    fiveHour: fiveHour ?? { utilization: 0, resetsAt: null },
    sevenDay: weekly ?? { utilization: 0, resetsAt: null },
    limitsAvailable: true,
    available: true,
    lastUpdated: now,
  };
}

function runAgyUsage(executablePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executablePath, ['usage', '--json'], {
      timeout: USAGE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim().split('\n').pop();
        reject(new Error(detail || error.message));
        return;
      }
      resolve(String(stdout));
    });
  });
}

class GeminiUsageServiceImpl {
  private cachedUsage: GeminiUsageData | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastActivityTime: number = 0;
  private isPolling: boolean = false;
  private isSleeping: boolean = true;

  initialize(): void {
    logger.main.info('[GeminiUsageService] Initialized (sleeping until activity detected)');
  }

  async recordActivity(): Promise<void> {
    this.lastActivityTime = Date.now();

    if (this.isSleeping) {
      this.isSleeping = false;
      this.startPolling();
      await this.refresh();
    }
  }

  getCachedUsage(): GeminiUsageData | null {
    return this.cachedUsage;
  }

  /** The current quota, or null without the CLI, which hides the chip. */
  async refresh(): Promise<GeminiUsageData | null> {
    try {
      await ensureAntigravityAvailability();
      const { installed, executablePath } = getCachedHeadlessAgentAvailability('antigravity-acp');
      if (!installed || !executablePath) {
        this.cachedUsage = null;
        this.broadcastUpdate();
        return null;
      }

      const usageData = parseAgyUsage(await runAgyUsage(executablePath));
      this.cachedUsage = usageData;
      this.broadcastUpdate();
      return usageData;
    } catch (error) {
      logger.main.error('[GeminiUsageService] Error refreshing usage:', error);
      const muted = this.makeUnavailable(
        error instanceof Error ? error.message : 'Unknown error reading Gemini usage',
      );
      this.cachedUsage = muted;
      this.broadcastUpdate();
      return muted;
    }
  }

  stop(): void {
    this.stopPolling();
    logger.main.info('[GeminiUsageService] Stopped');
  }

  private startPolling(): void {
    if (this.isPolling) return;

    this.isPolling = true;
    this.pollTimer = setInterval(() => {
      this.pollTick();
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.isPolling = false;
  }

  private async pollTick(): Promise<void> {
    const timeSinceActivity = Date.now() - this.lastActivityTime;
    if (timeSinceActivity > IDLE_TIMEOUT_MS) {
      logger.main.info('[GeminiUsageService] Going to sleep due to inactivity');
      this.isSleeping = true;
      this.stopPolling();
      return;
    }

    await this.refresh();
  }

  private makeUnavailable(error: string, notStarted = false): GeminiUsageData {
    return {
      fiveHour: { utilization: 0, resetsAt: null },
      sevenDay: { utilization: 0, resetsAt: null },
      limitsAvailable: false,
      available: false,
      lastUpdated: Date.now(),
      error,
      authRequired: /please sign in to view account usage|not signed in/i.test(error),
      notStarted,
    };
  }

  private broadcastUpdate(): void {
    const windows = BrowserWindow.getAllWindows();
    for (const window of windows) {
      if (!window.isDestroyed()) {
        window.webContents.send('gemini-usage:update', this.cachedUsage);
      }
    }
  }
}

// Singleton instance
export const geminiUsageService = new GeminiUsageServiceImpl();
