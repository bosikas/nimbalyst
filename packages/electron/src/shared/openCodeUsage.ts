import type { UsageWeekRecord } from './usageHistory';

export interface OpenCodeUsageWindow {
  /** 0-100 percentage of allowance consumed in this window. */
  utilization: number;
  /** ISO timestamp when this window resets, or null if unavailable. */
  resetsAt: string | null;
  /** Optional ISO timestamp when this window started (reported by Console billing meters). */
  startsAt?: string | null;
  /** Reported window status from the OpenCode Go API. */
  status: 'ok' | 'rate-limited';
}

export interface OpenCodeUsageData {
  /** Rolling 5-hour window. */
  rolling: OpenCodeUsageWindow;
  /** Weekly window (7 days). */
  weekly: OpenCodeUsageWindow;
  /** Monthly billing-cycle window. */
  monthly: OpenCodeUsageWindow;
  /** True when valid usage limits were returned. */
  limitsAvailable?: boolean;
  /** True when OpenCode is installed, enabled, or authenticated. */
  available?: boolean;
  /** Unix timestamp (ms) when this snapshot was last updated. */
  lastUpdated: number;
  /** Human-readable error or state explanation. */
  error?: string;
  /** True when no valid OpenCode credentials exist or the token was rejected/expired. */
  authRequired?: boolean;
  /** True when the account is authenticated but has no active OpenCode Go subscription. */
  notSubscribed?: boolean;
  /** Account metadata when signed in via OpenCode Console OAuth. */
  account?: {
    email?: string;
    orgName?: string;
    orgId?: string;
    authMethod: 'oauth' | 'apikey';
    consoleUrl?: string;
  };
  /** Weekly usage history persisted across restarts. */
  weeklyHistory?: UsageWeekRecord[];
}

export interface OpenCodeAuthStatus {
  installed: boolean;
  version: string | null;
  isLoggedIn: boolean;
  authMethod: 'oauth' | 'apikey' | null;
  email: string | null;
  orgId: string | null;
  orgName: string | null;
  server: string;
  source: 'opencode-db' | 'auth-json' | 'nimbalyst-settings' | null;
  message: string;
  error?: string;
}

export interface OpenCodeDeviceLoginChallenge {
  id: string;
  verificationUrl: string;
  userCode: string;
  expiresIn: number;
}

export interface OpenCodeDeviceLoginStatus {
  id: string;
  status: 'pending' | 'completed' | 'failed' | 'expired' | 'cancelled';
  error?: string;
  authStatus?: OpenCodeAuthStatus;
}
