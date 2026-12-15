/**
 * OpenCodeUsageService - Tracks OpenCode Go usage quotas (5-hour rolling, weekly, monthly).
 *
 * Mirrors CodexUsageService and GeminiUsageService:
 * - Queries the official OpenCode Go usage endpoint (`GET /zen/go/v1/usage`) with
 *   automatic Console API fallback (`GET /api/go/status`) for OAuth sign-ins.
 * - Refreshes expiring/rejected OAuth tokens automatically once per fetch.
 * - Persists weekly usage snapshots via `usageHistoryStore` for WeeklyUsageHistory.
 * - Activity-aware polling (30 min active interval, sleeps after 60 min idle).
 * - Broadcasts snapshots to all renderer windows on `'opencode-usage:update'`.
 */

import { BrowserWindow } from 'electron';
import type { OpenCodeUsageData, OpenCodeUsageWindow } from '../../shared/openCodeUsage';
import type { UsageWeekSample } from '../../shared/usageHistory';
import { logger } from '../utils/logger';
import { getAiSettingsStore } from '../utils/store';
import {
  getGoUsageOrigin,
  openCodeAuthService,
  type OpenCodeAuthService,
  type ResolvedOpenCodeCredential,
} from './OpenCodeAuthService';
import { usageHistoryStore } from './UsageHistoryStore';

const POLL_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes before going to sleep
const REQUEST_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function emptyWindow(): OpenCodeUsageWindow {
  return { utilization: 0, resetsAt: null, status: 'ok' };
}

function parseIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function parseGoWindow(raw: unknown, label: string): OpenCodeUsageWindow {
  if (!isRecord(raw)) {
    throw new Error(`OpenCode Go ${label} window is missing.`);
  }
  const status = raw.status === 'rate-limited' ? 'rate-limited' : raw.status === 'ok' ? 'ok' : null;
  if (!status) {
    throw new Error(`OpenCode Go ${label} window has invalid status.`);
  }
  const percent = raw.percent;
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new Error(`OpenCode Go ${label} percent is invalid.`);
  }
  const resetsAt = parseIsoTimestamp(raw.resetsAt);
  return {
    utilization: status === 'rate-limited' ? 100 : clampPercent(percent),
    resetsAt,
    status,
  };
}

/**
 * Parse `GET https://opencode.ai/zen/go/v1/usage` response payload.
 * Shape: `{ usage: { rolling, weekly, monthly } }`.
 */
export function parseOpenCodeGoUsageResponse(
  payload: unknown,
  now = Date.now(),
): OpenCodeUsageData {
  if (!isRecord(payload) || !isRecord(payload.usage)) {
    throw new Error('OpenCode Go usage response is missing the usage object.');
  }
  const { usage } = payload;
  return {
    rolling: parseGoWindow(usage.rolling, 'rolling'),
    weekly: parseGoWindow(usage.weekly, 'weekly'),
    monthly: parseGoWindow(usage.monthly, 'monthly'),
    limitsAvailable: true,
    available: true,
    lastUpdated: now,
  };
}

function asFiniteNumber(value: unknown): number | null {
  const num = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(num) ? num : null;
}

function parseConsoleMeter(
  meter: unknown,
  fallbackResetsAt: string | null,
  fallbackStartsAt: string | null,
  label: string,
): OpenCodeUsageWindow {
  if (!isRecord(meter)) {
    throw new Error(`OpenCode Console ${label} meter is missing.`);
  }
  const limit = asFiniteNumber(meter.limitMicroCents);
  const used = asFiniteNumber(meter.usedMicroCents);
  if (limit === null || used === null || limit < 0 || used < 0) {
    throw new Error(`OpenCode Console ${label} meter values are invalid.`);
  }
  const utilization = limit === 0 ? (used > 0 ? 100 : 0) : clampPercent((used / limit) * 100);
  const resetsAt = parseIsoTimestamp(meter.resetsAt) ?? fallbackResetsAt;
  const startsAt = parseIsoTimestamp(meter.startsAt) ?? fallbackStartsAt;
  return {
    utilization,
    resetsAt,
    ...(startsAt ? { startsAt } : {}),
    status: utilization >= 100 ? 'rate-limited' : 'ok',
  };
}

/**
 * Parse `GET ${consoleServer}/api/go/status` response payload.
 * Returns `null` when `access` is absent (no active Go subscription).
 */
export function parseOpenCodeConsoleGoStatus(
  payload: unknown,
  now = Date.now(),
): OpenCodeUsageData | null {
  if (payload === null) return null;
  if (!isRecord(payload)) {
    throw new Error('OpenCode Console status response is not an object.');
  }
  if (!isRecord(payload.access)) {
    return null;
  }
  const { access } = payload;
  if (!isRecord(access.meters)) {
    throw new Error('OpenCode Console status response is missing meters.');
  }
  const fallbackResetsAt = parseIsoTimestamp(access.endsAt);
  const fallbackStartsAt = parseIsoTimestamp(access.startsAt);
  return {
    rolling: parseConsoleMeter(access.meters.fiveHour, fallbackResetsAt, null, 'fiveHour'),
    weekly: parseConsoleMeter(access.meters.week, fallbackResetsAt, null, 'week'),
    monthly: parseConsoleMeter(access.meters.month, fallbackResetsAt, fallbackStartsAt, 'month'),
    limitsAvailable: true,
    available: true,
    lastUpdated: now,
  };
}

function isEntitlementErrorBody(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { type?: unknown; error?: { type?: unknown } };
    return parsed?.type === 'error' && parsed?.error?.type === 'EntitlementError';
  } catch {
    return false;
  }
}

export function openCodeUsageWeekSamples(data: OpenCodeUsageData): UsageWeekSample[] {
  if (!data.limitsAvailable || !data.weekly.resetsAt) return [];
  return [
    {
      meter: 'opencode:weekly',
      label: 'Weekly',
      utilization: data.weekly.utilization,
      resetsAt: data.weekly.resetsAt,
    },
  ];
}

function isOpenCodeEnabledInSettings(): boolean {
  try {
    const store = getAiSettingsStore();
    const providers = store.get('providerSettings') as Record<string, { enabled?: boolean }> | undefined;
    if (providers?.opencode?.enabled === true) return true;
    const legacy = store.get('providers') as Record<string, { enabled?: boolean }> | undefined;
    return legacy?.opencode?.enabled === true;
  } catch {
    return false;
  }
}

function buildAccountMeta(credential: ResolvedOpenCodeCredential): OpenCodeUsageData['account'] {
  return {
    email: credential.email,
    orgName: credential.orgName,
    orgId: credential.orgId,
    authMethod: credential.type,
    consoleUrl: `${credential.server}/go`,
  };
}

export interface OpenCodeUsageDeps {
  authService?: OpenCodeAuthService;
  fetchImpl?: typeof fetch;
  now?: () => number;
  isProviderEnabled?: () => boolean;
  recordHistory?: (samples: UsageWeekSample[], now: number) => Promise<OpenCodeUsageData['weeklyHistory']>;
  broadcast?: (usage: OpenCodeUsageData | null) => void;
}

export class OpenCodeUsageServiceImpl {
  private readonly authService: OpenCodeAuthService;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly isProviderEnabled: () => boolean;
  private readonly recordHistory: (samples: UsageWeekSample[], now: number) => Promise<OpenCodeUsageData['weeklyHistory']>;
  private readonly broadcastFn: (usage: OpenCodeUsageData | null) => void;

  private cachedUsage: OpenCodeUsageData | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastActivityTime = 0;
  private isPolling = false;
  private isSleeping = true;
  private unsubscribeAuth: (() => void) | null = null;

  constructor(deps: OpenCodeUsageDeps = {}) {
    this.authService = deps.authService ?? openCodeAuthService;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.isProviderEnabled = deps.isProviderEnabled ?? isOpenCodeEnabledInSettings;
    this.recordHistory = deps.recordHistory ?? ((samples, ts) => usageHistoryStore.record('opencode', samples, ts));
    this.broadcastFn = deps.broadcast ?? ((usage) => {
      try {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('opencode-usage:update', usage);
          }
        }
      } catch {
        // BrowserWindow unavailable in tests
      }
    });
  }

  initialize(): void {
    if (!this.unsubscribeAuth) {
      this.unsubscribeAuth = this.authService.onAuthChanged(() => {
        void this.refresh();
      });
    }
    logger.main.info('[OpenCodeUsageService] Initialized (sleeping until activity detected)');
  }

  async recordActivity(): Promise<void> {
    this.lastActivityTime = this.now();
    if (this.isSleeping) {
      this.isSleeping = false;
      this.startPolling();
      await this.refresh();
    }
  }

  getCachedUsage(): OpenCodeUsageData | null {
    return this.cachedUsage;
  }

  async refresh(): Promise<OpenCodeUsageData | null> {
    const timestamp = this.now();
    try {
      let credential = await this.authService.resolveUsableCredential();
      const installed = Boolean(this.authService.resolveExecutable());
      const enabled = this.isProviderEnabled();

      if (!credential) {
        if (!installed && !enabled) {
          this.cachedUsage = null;
          this.broadcastUpdate();
          return null;
        }
        this.cachedUsage = {
          rolling: emptyWindow(),
          weekly: emptyWindow(),
          monthly: emptyWindow(),
          limitsAvailable: false,
          available: true,
          authRequired: true,
          error: 'Sign in to OpenCode to view Go usage.',
          lastUpdated: timestamp,
        };
        this.broadcastUpdate();
        return this.cachedUsage;
      }

      let result = await this.fetchGoUsage(credential, timestamp);

      // If an OAuth token was rejected with 401, rotate once and retry.
      if (result.kind === 'unauthorized' && credential.type === 'oauth' && credential.refreshToken) {
        const refreshed = await this.authService.refreshOAuthCredential(credential);
        if (refreshed) {
          credential = refreshed;
          result = await this.fetchGoUsage(credential, timestamp);
        }
      }

      const account = buildAccountMeta(credential);

      if (result.kind === 'ok') {
        const weeklyHistory = await this.recordHistory(openCodeUsageWeekSamples(result.data), timestamp).catch(() => undefined);
        this.cachedUsage = {
          ...result.data,
          account,
          ...(weeklyHistory ? { weeklyHistory } : {}),
        };
        this.broadcastUpdate();
        return this.cachedUsage;
      }

      if (result.kind === 'not-subscribed') {
        this.cachedUsage = {
          rolling: emptyWindow(),
          weekly: emptyWindow(),
          monthly: emptyWindow(),
          limitsAvailable: false,
          available: true,
          notSubscribed: true,
          account,
          error: 'No active OpenCode Go subscription on this account.',
          lastUpdated: timestamp,
        };
        this.broadcastUpdate();
        return this.cachedUsage;
      }

      if (result.kind === 'unauthorized') {
        this.cachedUsage = {
          rolling: emptyWindow(),
          weekly: emptyWindow(),
          monthly: emptyWindow(),
          limitsAvailable: false,
          available: true,
          authRequired: true,
          account,
          error: 'OpenCode sign-in expired. Sign in again to view Go usage.',
          lastUpdated: timestamp,
        };
        this.broadcastUpdate();
        return this.cachedUsage;
      }

      this.cachedUsage = {
        rolling: emptyWindow(),
        weekly: emptyWindow(),
        monthly: emptyWindow(),
        limitsAvailable: false,
        available: true,
        account,
        error: result.error,
        lastUpdated: timestamp,
      };
      this.broadcastUpdate();
      return this.cachedUsage;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.main.warn('[OpenCodeUsageService] Failed to refresh usage:', message);
      this.cachedUsage = {
        rolling: emptyWindow(),
        weekly: emptyWindow(),
        monthly: emptyWindow(),
        limitsAvailable: false,
        available: true,
        error: message,
        lastUpdated: timestamp,
      };
      this.broadcastUpdate();
      return this.cachedUsage;
    }
  }

  private async fetchGoUsage(
    credential: ResolvedOpenCodeCredential,
    timestamp: number,
  ): Promise<
    | { kind: 'ok'; data: OpenCodeUsageData }
    | { kind: 'unauthorized' }
    | { kind: 'not-subscribed' }
    | { kind: 'error'; error: string }
  > {
    const origin = getGoUsageOrigin(credential.server);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credential.token}`,
      Accept: 'application/json',
      ...(credential.type === 'oauth' && credential.orgId ? { 'x-opencode-org-id': credential.orgId } : {}),
    };

    try {
      const response = await this.fetchWithTimeout(`${origin}/zen/go/v1/usage`, { method: 'GET', headers });
      if (response.status === 401) {
        return { kind: 'unauthorized' };
      }
      if (response.status === 403) {
        const bodyText = await response.text().catch(() => '');
        if (isEntitlementErrorBody(bodyText) || credential.type === 'apikey') {
          return { kind: 'not-subscribed' };
        }
        // For OAuth, fall back to Console `/api/go/status` before concluding not-subscribed.
      } else if (response.ok) {
        const json = await response.json();
        return { kind: 'ok', data: parseOpenCodeGoUsageResponse(json, timestamp) };
      } else if (credential.type !== 'oauth') {
        return { kind: 'error', error: `OpenCode Go usage returned HTTP ${response.status}.` };
      }
    } catch (error) {
      if (credential.type !== 'oauth') {
        return { kind: 'error', error: error instanceof Error ? error.message : String(error) };
      }
    }

    // OAuth fallback: Console API `/api/go/status`
    const consoleHeaders: Record<string, string> = {
      Authorization: `Bearer ${credential.token}`,
      Accept: 'application/json',
      ...(credential.orgId ? { 'x-org-id': credential.orgId } : {}),
    };
    const consoleRes = await this.fetchWithTimeout(`${credential.server}/api/go/status`, {
      method: 'GET',
      headers: consoleHeaders,
    });
    if (consoleRes.status === 401) {
      return { kind: 'unauthorized' };
    }
    if (consoleRes.status === 404) {
      return { kind: 'not-subscribed' };
    }
    if (!consoleRes.ok) {
      return { kind: 'error', error: `OpenCode Console Go status returned HTTP ${consoleRes.status}.` };
    }
    const consoleJson = await consoleRes.json();
    const parsed = parseOpenCodeConsoleGoStatus(consoleJson, timestamp);
    if (!parsed) {
      return { kind: 'not-subscribed' };
    }
    return { kind: 'ok', data: parsed };
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private startPolling(): void {
    if (this.isPolling) return;
    this.isPolling = true;
    this.pollTimer = setInterval(() => {
      void this.pollTick();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private async pollTick(): Promise<void> {
    if (this.now() - this.lastActivityTime > IDLE_TIMEOUT_MS) {
      this.stopPolling();
      this.isSleeping = true;
      return;
    }
    await this.refresh();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.isPolling = false;
  }

  private broadcastUpdate(): void {
    this.broadcastFn(this.cachedUsage);
  }

  stop(): void {
    this.stopPolling();
    this.isSleeping = true;
    this.cachedUsage = null;
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = null;
  }
}

export const openCodeUsageService = new OpenCodeUsageServiceImpl();
