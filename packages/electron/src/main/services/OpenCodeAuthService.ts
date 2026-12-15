/**
 * OpenCodeAuthService - Authentication and credential resolution for OpenCode & OpenCode Go.
 *
 * Supports both OpenCode 2 (Console OAuth device flow + SQLite credential store) and
 * OpenCode 1 / API-key workflows (`~/.local/share/opencode/auth.json` + Nimbalyst settings):
 * - Reads active credentials from OpenCode 2 `opencode.db` (read-only), `auth.json`,
 *   and Nimbalyst's encrypted provider credential store (never `process.env`).
 * - Runs the official OpenCode Console OAuth 2.0 device flow (`POST /auth/device/code` ->
 *   browser verification -> `POST /auth/device/token` -> `/api/user` & `/api/orgs`).
 * - Refreshes expiring OAuth tokens (`grant_type=refresh_token`) and persists rotations.
 * - Validates OpenCode Go API keys live against `GET /zen/go/v1/usage` before saving.
 * - Persists credentials atomically (`0o600`) to `auth.json` (preserving all other
 *   providers) and imports into OpenCode 2 via `opencode auth import` when available.
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fsSync from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { BrowserWindow } from 'electron';
import type {
  OpenCodeAuthStatus,
  OpenCodeDeviceLoginChallenge,
  OpenCodeDeviceLoginStatus,
} from '../../shared/openCodeUsage';
import { logger } from '../utils/logger';
import { getProviderApiKeyFromSettings } from '../utils/store';
import { getProviderCredentials } from './credentials/providerCredentials';
import {
  resolveOpenCodeDataDir,
  resolveOpenCodeDbPath,
  resolveOpenCodeExecutable,
} from './OpenCodeModelCatalogService';
import { getEnhancedPath } from './shellEnvironment';

export const OPENCODE_DEFAULT_CONSOLE_SERVER = 'https://opencode.ai/console';
export const OPENCODE_CLIENT_ID = 'opencode-cli';
const OAUTH_REFRESH_MARGIN_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MAX_DEVICE_POLL_MS = 10 * 60_000;

export interface ResolvedOpenCodeCredential {
  type: 'oauth' | 'apikey';
  token: string;
  refreshToken?: string;
  expiresAt?: number;
  email?: string;
  accountId?: string;
  orgId?: string;
  orgName?: string;
  server: string;
  source: 'opencode-db' | 'auth-json' | 'nimbalyst-settings';
}

export interface OpenCodeApiKeyLoginResult {
  success: boolean;
  hasGoSubscription?: boolean;
  message?: string;
  error?: string;
  authStatus?: OpenCodeAuthStatus;
}

export interface OpenCodeAuthDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  getDataDir?: () => string;
  getDbPath?: () => string | null;
  getEnhancedPath?: () => string;
  getSettingsApiKey?: () => string | null;
  setSettingsApiKey?: (apiKey: string | null) => void;
  getCliVersion?: (executablePath: string) => Promise<string | null>;
  importCredentialToCli?: (executablePath: string, payloadJson: string) => Promise<boolean>;
  logoutFromCli?: (executablePath: string) => Promise<void>;
  broadcast?: (channel: string, payload?: unknown) => void;
}

interface ActiveDeviceFlow {
  id: string;
  server: string;
  verificationUrl: string;
  userCode: string;
  expiresIn: number;
  status: OpenCodeDeviceLoginStatus['status'];
  error?: string;
  authStatus?: OpenCodeAuthStatus;
  controller: AbortController;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeConsoleServer(server?: string): string {
  const raw = (server?.trim() || OPENCODE_DEFAULT_CONSOLE_SERVER).replace(/\/+$/, '');
  const rewritten = raw.replace(/^https:\/\/console\.opencode\.ai(?=\/|$)/, OPENCODE_DEFAULT_CONSOLE_SERVER);
  const parsed = new URL(rewritten);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OpenCode Console server must use HTTP or HTTPS.');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function getGoUsageOrigin(server?: string): string {
  try {
    return new URL(normalizeConsoleServer(server)).origin;
  } catch {
    return 'https://opencode.ai';
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultGetCliVersion(executablePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      executablePath,
      ['--version'],
      { timeout: 5_000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const trimmed = String(stdout || '').trim();
        resolve(trimmed || null);
      },
    );
  });
}

async function defaultImportCredentialToCli(executablePath: string, payloadJson: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(executablePath, ['auth', 'import'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve(false);
      }, 10_000);
      child.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
      child.stdin.on('error', () => {
        // ignore broken pipe on OpenCode 1.x which has no `auth import`
      });
      child.stdin.end(payloadJson);
    } catch {
      resolve(false);
    }
  });
}

async function defaultLogoutFromCli(executablePath: string): Promise<void> {
  for (const target of ['opencode', 'opencode-go']) {
    await new Promise<void>((resolve) => {
      execFile(
        executablePath,
        ['auth', 'logout', target],
        { timeout: 5_000, windowsHide: true },
        () => resolve(),
      );
    });
  }
}

function defaultBroadcast(channel: string, payload?: unknown): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    }
  } catch {
    // Electron BrowserWindow unavailable in unit tests
  }
}

function defaultSetSettingsApiKey(apiKey: string | null): void {
  try {
    const vault = getProviderCredentials();
    if (apiKey) {
      vault.set('opencode', apiKey);
    } else {
      vault.delete('opencode');
    }
  } catch (error) {
    logger.ai.warn('[OpenCodeAuth] Could not sync opencode API key with Nimbalyst credential store:', error);
  }
}

function defaultGetSettingsApiKey(): string | null {
  try {
    return getProviderApiKeyFromSettings('opencode');
  } catch {
    return null;
  }
}

function parseCredentialEntry(
  raw: unknown,
  source: ResolvedOpenCodeCredential['source'],
): ResolvedOpenCodeCredential | null {
  if (!isRecord(raw)) return null;
  const metadata = isRecord(raw.metadata) ? raw.metadata : {};
  const text = (key: string): string | undefined => {
    const fromMeta = metadata[key];
    if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim();
    const fromRoot = raw[key];
    if (typeof fromRoot === 'string' && fromRoot.trim()) return fromRoot.trim();
    return undefined;
  };

  if (raw.type === 'oauth') {
    const access = typeof raw.access === 'string' ? raw.access.trim() : '';
    if (!access) return null;
    const refresh = typeof raw.refresh === 'string' && raw.refresh.trim() ? raw.refresh.trim() : undefined;
    const expiresAt = typeof raw.expires === 'number' && Number.isFinite(raw.expires) && raw.expires > 0
      ? raw.expires
      : undefined;
    let server = OPENCODE_DEFAULT_CONSOLE_SERVER;
    try {
      server = normalizeConsoleServer(text('server') ?? text('enterpriseUrl'));
    } catch {
      server = OPENCODE_DEFAULT_CONSOLE_SERVER;
    }
    return {
      type: 'oauth',
      token: access,
      refreshToken: refresh,
      expiresAt,
      email: text('email'),
      accountId: text('accountID') ?? text('accountId'),
      orgId: text('orgID') ?? text('orgId'),
      orgName: text('orgName'),
      server,
      source,
    };
  }

  if (raw.type === 'api' || raw.type === 'key') {
    const key = typeof raw.key === 'string' ? raw.key.trim() : '';
    if (!key) return null;
    return {
      type: 'apikey',
      token: key,
      server: OPENCODE_DEFAULT_CONSOLE_SERVER,
      source,
    };
  }

  return null;
}

export class OpenCodeAuthService {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly getDataDir: () => string;
  private readonly getDbPath: () => string | null;
  private readonly getEnhancedPathFn: () => string;
  private readonly getSettingsApiKey: () => string | null;
  private readonly setSettingsApiKey: (apiKey: string | null) => void;
  private readonly getCliVersionFn: (executablePath: string) => Promise<string | null>;
  private readonly importCredentialToCli: (executablePath: string, payloadJson: string) => Promise<boolean>;
  private readonly logoutFromCli: (executablePath: string) => Promise<void>;
  private readonly broadcastFn: (channel: string, payload?: unknown) => void;

  private activeDeviceFlow: ActiveDeviceFlow | null = null;
  private completedFlows = new Map<string, OpenCodeDeviceLoginStatus>();
  private authChangedListeners = new Set<() => void>();
  private refreshInFlight: Promise<ResolvedOpenCodeCredential | null> | null = null;

  constructor(deps: OpenCodeAuthDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? defaultSleep;
    this.getDataDir = deps.getDataDir ?? (() => resolveOpenCodeDataDir({ xdgDataHome: process.env.XDG_DATA_HOME, homedir: os.homedir() }));
    this.getDbPath = deps.getDbPath ?? (() => resolveOpenCodeDbPath({ xdgDataHome: process.env.XDG_DATA_HOME, homedir: os.homedir() }));
    this.getEnhancedPathFn = deps.getEnhancedPath ?? getEnhancedPath;
    this.getSettingsApiKey = deps.getSettingsApiKey ?? defaultGetSettingsApiKey;
    this.setSettingsApiKey = deps.setSettingsApiKey ?? defaultSetSettingsApiKey;
    this.getCliVersionFn = deps.getCliVersion ?? defaultGetCliVersion;
    this.importCredentialToCli = deps.importCredentialToCli ?? defaultImportCredentialToCli;
    this.logoutFromCli = deps.logoutFromCli ?? defaultLogoutFromCli;
    this.broadcastFn = deps.broadcast ?? defaultBroadcast;
  }

  onAuthChanged(listener: () => void): () => void {
    this.authChangedListeners.add(listener);
    return () => {
      this.authChangedListeners.delete(listener);
    };
  }

  private notifyAuthChanged(): void {
    this.broadcastFn('opencode-auth:updated', { timestamp: this.now() });
    for (const listener of this.authChangedListeners) {
      try {
        listener();
      } catch (error) {
        logger.ai.warn('[OpenCodeAuth] Auth change listener failed:', error);
      }
    }
  }

  getAuthJsonPath(): string {
    return path.join(this.getDataDir(), 'auth.json');
  }

  resolveExecutable(): string | null {
    return resolveOpenCodeExecutable(this.getEnhancedPathFn());
  }

  /**
   * Resolve the best available credential for OpenCode / OpenCode Go.
   * Priority:
   * 1. OpenCode 2 SQLite `credential` table (active `opencode` OAuth -> `opencode-go` key -> `opencode` key)
   * 2. OpenCode 1 `auth.json` (`opencode` OAuth -> `opencode-go` key -> `opencode` key)
   * 3. Nimbalyst settings `opencode` API key
   */
  async resolveCredential(): Promise<ResolvedOpenCodeCredential | null> {
    const fromDb = this.readCredentialFromSqlite();
    if (fromDb) return fromDb;

    const fromAuthJson = await this.readCredentialFromAuthJson();
    if (fromAuthJson) return fromAuthJson;

    const settingsKey = this.getSettingsApiKey()?.trim();
    if (settingsKey && settingsKey !== 'not-required') {
      return {
        type: 'apikey',
        token: settingsKey,
        server: OPENCODE_DEFAULT_CONSOLE_SERVER,
        source: 'nimbalyst-settings',
      };
    }

    return null;
  }

  /**
   * Resolve a ready-to-use credential, refreshing an expiring OAuth access token first.
   */
  async resolveUsableCredential(forceRefresh = false): Promise<ResolvedOpenCodeCredential | null> {
    const credential = await this.resolveCredential();
    if (!credential) return null;
    if (credential.type !== 'oauth' || !credential.refreshToken) return credential;

    const isExpiring =
      forceRefresh ||
      (credential.expiresAt !== undefined && credential.expiresAt <= this.now() + OAUTH_REFRESH_MARGIN_MS);
    if (!isExpiring) return credential;

    const refreshed = await this.refreshOAuthCredential(credential);
    return refreshed ?? credential;
  }

  async refreshOAuthCredential(
    credential: ResolvedOpenCodeCredential,
  ): Promise<ResolvedOpenCodeCredential | null> {
    if (credential.type !== 'oauth' || !credential.refreshToken) return null;
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      try {
        const response = await this.fetchWithTimeout(`${credential.server}/auth/device/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: credential.refreshToken,
            client_id: OPENCODE_CLIENT_ID,
          }),
        });
        if (!response.ok) return null;
        const body = (await response.json()) as Record<string, unknown>;
        const accessToken = typeof body.access_token === 'string' ? body.access_token.trim() : '';
        const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : credential.refreshToken;
        const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : 3600;
        if (!accessToken) return null;

        const orgId = typeof body.org_id === 'string' && body.org_id.trim()
          ? body.org_id.trim()
          : credential.orgId;
        const orgName = orgId && orgId === credential.orgId ? credential.orgName : (orgId ?? credential.orgName);

        const rotated: ResolvedOpenCodeCredential = {
          ...credential,
          token: accessToken,
          refreshToken,
          expiresAt: this.now() + expiresIn * 1000,
          orgId,
          orgName,
        };
        await this.persistOAuthCredential(rotated);
        return rotated;
      } catch (error) {
        logger.ai.warn('[OpenCodeAuth] OAuth refresh failed:', error);
        return null;
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  async getStatus(): Promise<OpenCodeAuthStatus> {
    const executable = this.resolveExecutable();
    const version = executable ? await this.getCliVersionFn(executable) : null;
    const installed = Boolean(executable);
    const credential = await this.resolveCredential();

    if (!credential) {
      return {
        installed,
        version,
        isLoggedIn: false,
        authMethod: null,
        email: null,
        orgId: null,
        orgName: null,
        server: OPENCODE_DEFAULT_CONSOLE_SERVER,
        source: null,
        message: 'Not signed in to OpenCode Go.',
      };
    }

    const message = credential.type === 'oauth'
      ? credential.orgName
        ? `Signed in with OpenCode (${credential.orgName}).`
        : 'Signed in with OpenCode account.'
      : 'Signed in with OpenCode Go API key.';

    return {
      installed,
      version,
      isLoggedIn: true,
      authMethod: credential.type,
      email: credential.email ?? null,
      orgId: credential.orgId ?? null,
      orgName: credential.orgName ?? null,
      server: credential.server,
      source: credential.source,
      message,
    };
  }

  /**
   * Start OpenCode Console OAuth 2.0 device flow (`POST /auth/device/code`).
   * Background polling continues until approval, expiry, or cancellation.
   */
  async startDeviceLogin(serverInput?: string): Promise<OpenCodeDeviceLoginChallenge> {
    const server = normalizeConsoleServer(serverInput);
    // Cancel any previous in-flight flow so only one attempt runs at a time.
    this.cancelActiveDeviceFlow();

    const response = await this.fetchWithTimeout(`${server}/auth/device/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: OPENCODE_CLIENT_ID,
        supports_org_scope: true,
      }),
    });

    if (!response.ok) {
      const detail = await safeReadErrorSnippet(response);
      throw new Error(`Could not start OpenCode sign-in (HTTP ${response.status}${detail ? `: ${detail}` : ''}).`);
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const deviceCode = typeof payload.device_code === 'string' ? payload.device_code.trim() : '';
    const userCode = typeof payload.user_code === 'string' ? payload.user_code.trim() : '';
    const verificationRaw =
      typeof payload.verification_uri_complete === 'string'
        ? payload.verification_uri_complete.trim()
        : typeof payload.verification_uri === 'string'
          ? payload.verification_uri.trim()
          : '';
    const expiresIn =
      typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
        ? payload.expires_in
        : 600;
    const intervalSec =
      typeof payload.interval === 'number' && Number.isFinite(payload.interval) && payload.interval > 0
        ? payload.interval
        : DEFAULT_POLL_INTERVAL_MS / 1000;

    if (!deviceCode || !userCode || !verificationRaw) {
      throw new Error('OpenCode Console returned an incomplete device sign-in response.');
    }

    const verificationUrl = new URL(verificationRaw, `${server}/`);
    if (verificationUrl.protocol !== 'http:' && verificationUrl.protocol !== 'https:') {
      throw new Error('OpenCode Console returned an invalid sign-in URL.');
    }

    const id = randomUUID();
    const controller = new AbortController();
    const flow: ActiveDeviceFlow = {
      id,
      server,
      verificationUrl: verificationUrl.href,
      userCode,
      expiresIn,
      status: 'pending',
      controller,
    };
    this.activeDeviceFlow = flow;

    void this.pollDeviceFlow(flow, deviceCode, Math.max(1000, intervalSec * 1000), Math.min(expiresIn * 1000, MAX_DEVICE_POLL_MS));

    return {
      id,
      verificationUrl: flow.verificationUrl,
      userCode: flow.userCode,
      expiresIn: flow.expiresIn,
    };
  }

  getDeviceLoginStatus(id: string): OpenCodeDeviceLoginStatus {
    if (this.activeDeviceFlow?.id === id) {
      return {
        id,
        status: this.activeDeviceFlow.status,
        error: this.activeDeviceFlow.error,
        authStatus: this.activeDeviceFlow.authStatus,
      };
    }
    const completed = this.completedFlows.get(id);
    if (completed) return completed;
    return { id, status: 'expired', error: 'Sign-in attempt not found or expired.' };
  }

  cancelDeviceLogin(id?: string): void {
    if (!this.activeDeviceFlow) return;
    if (id && this.activeDeviceFlow.id !== id) return;
    this.cancelActiveDeviceFlow();
  }

  private cancelActiveDeviceFlow(): void {
    const flow = this.activeDeviceFlow;
    if (!flow) return;
    flow.status = 'cancelled';
    flow.controller.abort();
    this.recordFlowCompletion(flow);
    this.activeDeviceFlow = null;
  }

  private recordFlowCompletion(flow: ActiveDeviceFlow): void {
    this.completedFlows.set(flow.id, {
      id: flow.id,
      status: flow.status,
      error: flow.error,
      authStatus: flow.authStatus,
    });
    // Cap history size so long-running processes stay bounded.
    if (this.completedFlows.size > 16) {
      const oldest = this.completedFlows.keys().next().value;
      if (oldest) this.completedFlows.delete(oldest);
    }
  }

  private async pollDeviceFlow(
    flow: ActiveDeviceFlow,
    deviceCode: string,
    initialIntervalMs: number,
    maxDurationMs: number,
  ): Promise<void> {
    const deadline = this.now() + maxDurationMs;
    let waitMs = initialIntervalMs;

    try {
      while (!flow.controller.signal.aborted && this.now() < deadline) {
        await this.sleep(waitMs, flow.controller.signal);
        if (flow.controller.signal.aborted) return;

        const response = await this.fetchWithTimeout(
          `${flow.server}/auth/device/token`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              device_code: deviceCode,
              client_id: OPENCODE_CLIENT_ID,
            }),
            signal: flow.controller.signal,
          },
        );

        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof body.access_token === 'string' && body.access_token.trim()) {
          const accessToken = body.access_token.trim();
          const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
          const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : 3600;
          const tokenOrgId = typeof body.org_id === 'string' && body.org_id.trim() ? body.org_id.trim() : undefined;

          const profile = await this.fetchAccountProfile(flow.server, accessToken, tokenOrgId);
          const credential: ResolvedOpenCodeCredential = {
            type: 'oauth',
            token: accessToken,
            refreshToken: refreshToken || undefined,
            expiresAt: this.now() + expiresIn * 1000,
            email: profile.email,
            accountId: profile.accountId,
            orgId: profile.orgId,
            orgName: profile.orgName,
            server: flow.server,
            source: 'auth-json',
          };

          await this.persistOAuthCredential(credential);
          const authStatus = await this.getStatus();
          flow.status = 'completed';
          flow.authStatus = authStatus;
          this.recordFlowCompletion(flow);
          if (this.activeDeviceFlow === flow) this.activeDeviceFlow = null;
          this.notifyAuthChanged();
          return;
        }

        const errorCode = typeof body.error === 'string' ? body.error : '';
        if (errorCode === 'authorization_pending') {
          continue;
        }
        if (errorCode === 'slow_down') {
          waitMs += 5_000;
          continue;
        }
        if (errorCode === 'expired_token') {
          flow.status = 'expired';
          flow.error = 'Sign-in code expired. Start again.';
          break;
        }
        if (errorCode === 'access_denied') {
          flow.status = 'failed';
          flow.error = 'OpenCode sign-in was declined.';
          break;
        }
        flow.status = 'failed';
        flow.error = errorCode
          ? `OpenCode sign-in failed (${errorCode}).`
          : `OpenCode sign-in failed (HTTP ${response.status}).`;
        break;
      }

      if (flow.status === 'pending' && !flow.controller.signal.aborted) {
        flow.status = 'expired';
        flow.error = 'OpenCode sign-in timed out. Start again.';
      }
    } catch (error) {
      if (!flow.controller.signal.aborted) {
        flow.status = 'failed';
        flow.error = error instanceof Error ? error.message : 'OpenCode sign-in failed.';
      }
    } finally {
      this.recordFlowCompletion(flow);
      if (this.activeDeviceFlow === flow) this.activeDeviceFlow = null;
    }
  }

  private async fetchAccountProfile(
    server: string,
    accessToken: string,
    tokenOrgId?: string,
  ): Promise<{ email?: string; accountId?: string; orgId?: string; orgName?: string }> {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    };
    const [userRes, orgsRes] = await Promise.all([
      this.fetchWithTimeout(`${server}/api/user`, { headers }).catch(() => null),
      this.fetchWithTimeout(`${server}/api/orgs`, { headers }).catch(() => null),
    ]);

    let email: string | undefined;
    let accountId: string | undefined;
    if (userRes?.ok) {
      const user = (await userRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (user) {
        if (typeof user.email === 'string' && user.email.trim()) email = user.email.trim();
        if (typeof user.id === 'string' && user.id.trim()) accountId = user.id.trim();
      }
    }

    let orgId = tokenOrgId;
    let orgName: string | undefined;
    if (orgsRes?.ok) {
      const orgs = (await orgsRes.json().catch(() => null)) as Array<Record<string, unknown>> | null;
      if (Array.isArray(orgs) && orgs.length > 0) {
        const validOrgs = orgs
          .filter((o) => typeof o?.id === 'string' && typeof o?.name === 'string')
          .map((o) => ({ id: String(o.id), name: String(o.name) }));
        const matched = tokenOrgId
          ? validOrgs.find((o) => o.id === tokenOrgId)
          : validOrgs.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))[0];
        if (matched) {
          orgId = matched.id;
          orgName = matched.name;
        }
      }
    }

    return { email, accountId, orgId, orgName };
  }

  /**
   * Validate an OpenCode Go API key live and persist it for both OpenCode CLI and Nimbalyst.
   */
  async loginWithApiKey(apiKey: string): Promise<OpenCodeApiKeyLoginResult> {
    const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!trimmed) {
      return { success: false, error: 'Enter an OpenCode Go API key first.' };
    }
    if (/[\r\n\0]/.test(trimmed) || trimmed.length > 4096) {
      return { success: false, error: 'Invalid API key format.' };
    }

    let hasGoSubscription = true;
    try {
      const response = await this.fetchWithTimeout('https://opencode.ai/zen/go/v1/usage', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${trimmed}`,
          Accept: 'application/json',
        },
      });
      if (response.status === 401) {
        return {
          success: false,
          error: 'API key was rejected by OpenCode (401 Unauthorized). Check your key in the OpenCode Console.',
        };
      }
      if (response.status === 403) {
        hasGoSubscription = false;
      } else if (!response.ok) {
        const detail = await safeReadErrorSnippet(response);
        return {
          success: false,
          error: `Could not verify key with OpenCode (HTTP ${response.status}${detail ? `: ${detail}` : ''}).`,
        };
      }
    } catch (error) {
      return {
        success: false,
        error: `Could not reach OpenCode to verify the API key: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    await this.persistApiKeyCredential(trimmed);
    this.setSettingsApiKey(trimmed);
    const authStatus = await this.getStatus();
    this.notifyAuthChanged();

    return {
      success: true,
      hasGoSubscription,
      message: hasGoSubscription
        ? 'Connected to OpenCode Go.'
        : 'API key saved, but no active OpenCode Go subscription was found on this workspace.',
      authStatus,
    };
  }

  /**
   * Revoke any active OAuth refresh token (best-effort) and remove stored OpenCode Go credentials.
   */
  async logout(): Promise<{ success: boolean; error?: string }> {
    this.cancelActiveDeviceFlow();
    try {
      const existing = await this.resolveCredential();
      if (existing?.type === 'oauth' && existing.refreshToken) {
        const body = new URLSearchParams({
          token: existing.refreshToken,
          token_type_hint: 'refresh_token',
          client_id: OPENCODE_CLIENT_ID,
        });
        await this.fetchWithTimeout(`${existing.server}/auth/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        }, 5_000).catch(() => undefined);
      }

      await this.removeFromAuthJson(['opencode', 'opencode-go']);
      this.setSettingsApiKey(null);

      const executable = this.resolveExecutable();
      if (executable) {
        await this.logoutFromCli(executable).catch(() => undefined);
      }

      this.notifyAuthChanged();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to sign out of OpenCode.',
      };
    }
  }

  private readCredentialFromSqlite(): ResolvedOpenCodeCredential | null {
    const dbPath = this.getDbPath();
    if (!dbPath || !fsSync.existsSync(dbPath)) return null;

    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const rows = db
        .prepare(
          `SELECT integration_id, active, value
           FROM credential
           WHERE integration_id IN ('opencode', 'opencode-go')
           ORDER BY active DESC, time_updated DESC, id DESC`,
        )
        .all() as Array<{ integration_id?: unknown; active?: unknown; value?: unknown }>;

      let fallbackKey: ResolvedOpenCodeCredential | null = null;
      for (const row of rows) {
        if (typeof row.value !== 'string') continue;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(row.value);
        } catch {
          continue;
        }
        const parsed = parseCredentialEntry(parsedJson, 'opencode-db');
        if (!parsed) continue;
        if (row.integration_id === 'opencode' && parsed.type === 'oauth') {
          return parsed;
        }
        if (row.integration_id === 'opencode-go' && parsed.type === 'apikey') {
          return parsed;
        }
        if (!fallbackKey) {
          fallbackKey = parsed;
        }
      }
      return fallbackKey;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  private async readCredentialFromAuthJson(): Promise<ResolvedOpenCodeCredential | null> {
    const authPath = this.getAuthJsonPath();
    try {
      const raw = await readFile(authPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!isRecord(parsed)) return null;

      // Prefer Console OAuth under `opencode`, then explicit `opencode-go` key, then `opencode` key.
      const opencodeEntry = parseCredentialEntry(parsed['opencode'], 'auth-json');
      if (opencodeEntry?.type === 'oauth') return opencodeEntry;

      const goEntry = parseCredentialEntry(parsed['opencode-go'], 'auth-json');
      if (goEntry) return goEntry;

      return opencodeEntry;
    } catch {
      return null;
    }
  }

  private async persistOAuthCredential(credential: ResolvedOpenCodeCredential): Promise<void> {
    await this.updateAuthJson((existing) => ({
      ...existing,
      opencode: {
        type: 'oauth',
        access: credential.token,
        refresh: credential.refreshToken ?? '',
        expires: credential.expiresAt ?? 0,
        ...(credential.accountId ? { accountId: credential.accountId } : {}),
        ...(credential.server !== OPENCODE_DEFAULT_CONSOLE_SERVER ? { enterpriseUrl: credential.server } : {}),
        metadata: {
          server: credential.server,
          ...(credential.accountId ? { accountID: credential.accountId } : {}),
          ...(credential.email ? { email: credential.email } : {}),
          ...(credential.orgId ? { orgID: credential.orgId } : {}),
          ...(credential.orgName ? { orgName: credential.orgName } : {}),
        },
      },
    }));

    // Also import into OpenCode 2's SQLite credential store if the CLI supports `auth import`.
    const executable = this.resolveExecutable();
    if (executable) {
      const importEntries = [
        {
          id: `nimbalyst-opencode-${randomUUID().slice(0, 8)}`,
          integrationID: 'opencode',
          label: credential.orgName || credential.email || 'OpenCode account',
          active: true,
          value: {
            type: 'oauth',
            methodID: 'device',
            access: credential.token,
            refresh: credential.refreshToken ?? '',
            expires: credential.expiresAt ?? 0,
            metadata: {
              server: credential.server,
              ...(credential.accountId ? { accountID: credential.accountId } : {}),
              ...(credential.email ? { email: credential.email } : {}),
              ...(credential.orgId ? { orgID: credential.orgId } : {}),
              ...(credential.orgName ? { orgName: credential.orgName } : {}),
            },
          },
        },
      ];
      await this.importCredentialToCli(executable, JSON.stringify(importEntries)).catch(() => false);
    }
  }

  private async persistApiKeyCredential(apiKey: string): Promise<void> {
    await this.updateAuthJson((existing) => ({
      ...existing,
      'opencode-go': {
        type: 'api',
        key: apiKey,
      },
    }));

    const executable = this.resolveExecutable();
    if (executable) {
      const importEntries = [
        {
          id: `nimbalyst-opencode-go-${randomUUID().slice(0, 8)}`,
          integrationID: 'opencode-go',
          label: 'OpenCode Go API key',
          active: true,
          value: {
            type: 'key',
            key: apiKey,
          },
        },
      ];
      await this.importCredentialToCli(executable, JSON.stringify(importEntries)).catch(() => false);
    }
  }

  private async removeFromAuthJson(keys: string[]): Promise<void> {
    const authPath = this.getAuthJsonPath();
    if (!fsSync.existsSync(authPath)) return;
    await this.updateAuthJson((existing) => {
      const next = { ...existing };
      for (const key of keys) {
        delete next[key];
      }
      return next;
    });
  }

  private async updateAuthJson(
    updater: (existing: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const authPath = this.getAuthJsonPath();
    const dir = path.dirname(authPath);
    await mkdir(dir, { recursive: true });

    let existing: Record<string, unknown> = {};
    try {
      const raw = await readFile(authPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) existing = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    const updated = updater(existing);
    const tempPath = path.join(dir, `.auth.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      if (process.platform !== 'win32') {
        await chmod(tempPath, 0o600).catch(() => undefined);
      }
      await rename(tempPath, authPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const externalSignal = init.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function safeReadErrorSnippet(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return '';
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      const msg =
        typeof parsed.error === 'object' && parsed.error && typeof parsed.error.message === 'string'
          ? parsed.error.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : typeof parsed.message === 'string'
              ? parsed.message
              : text;
      return msg.replace(/\s+/g, ' ').slice(0, 120);
    } catch {
      return text.replace(/\s+/g, ' ').slice(0, 120);
    }
  } catch {
    return '';
  }
}

export const openCodeAuthService = new OpenCodeAuthService();
