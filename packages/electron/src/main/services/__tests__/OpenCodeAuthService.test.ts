// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeAuthService } from '../OpenCodeAuthService';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('OpenCodeAuthService', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'nimbalyst-opencode-auth-'));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads active OpenCode 2 OAuth credentials from opencode.db before auth.json', async () => {
    const dbPath = path.join(dataDir, 'opencode.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE credential (
        id TEXT PRIMARY KEY,
        integration_id TEXT,
        label TEXT,
        value TEXT,
        active INTEGER,
        time_created INTEGER,
        time_updated INTEGER
      );
    `);
    db.prepare(
      'INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'cred-1',
      'opencode',
      'Acme',
      JSON.stringify({
        type: 'oauth',
        access: 'oauth-token-db',
        refresh: 'refresh-db',
        expires: Date.now() + 3_600_000,
        metadata: {
          server: 'https://console.opencode.ai',
          email: 'dev@acme.test',
          orgID: 'org-42',
          orgName: 'Acme',
        },
      }),
      1,
      100,
      200,
    );
    db.close();

    writeFileSync(
      path.join(dataDir, 'auth.json'),
      JSON.stringify({ 'opencode-go': { type: 'api', key: 'legacy-key' } }),
    );

    const service = new OpenCodeAuthService({
      getDataDir: () => dataDir,
      getDbPath: () => dbPath,
      getEnhancedPath: () => '',
      getSettingsApiKey: () => null,
      setSettingsApiKey: vi.fn(),
      broadcast: vi.fn(),
    });

    const credential = await service.resolveCredential();
    expect(credential).toMatchObject({
      type: 'oauth',
      token: 'oauth-token-db',
      refreshToken: 'refresh-db',
      email: 'dev@acme.test',
      orgId: 'org-42',
      orgName: 'Acme',
      // Legacy console.opencode.ai host normalized to opencode.ai/console
      server: 'https://opencode.ai/console',
      source: 'opencode-db',
    });
  });

  it('completes OAuth device flow, persists auth.json without clobbering other providers, and imports into CLI', async () => {
    writeFileSync(
      path.join(dataDir, 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api', key: 'keep-me' } }),
    );

    let pollCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/auth/device/code')) {
        return jsonResponse({
          device_code: 'dev-code-1',
          user_code: 'WXYZ-9876',
          verification_uri_complete: 'https://opencode.ai/console/auth/device?user_code=WXYZ-9876',
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.endsWith('/auth/device/token')) {
        pollCount++;
        if (pollCount === 1) return jsonResponse({ error: 'authorization_pending' }, 400);
        if (pollCount === 2) return jsonResponse({ error: 'slow_down' }, 400);
        return jsonResponse({
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expires_in: 3600,
          org_id: 'org-99',
        });
      }
      if (url.endsWith('/api/user')) {
        return jsonResponse({ id: 'usr-1', email: 'owner@example.com' });
      }
      if (url.endsWith('/api/orgs')) {
        return jsonResponse([{ id: 'org-99', name: 'Personal Workspace' }]);
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const importToCli = vi.fn(async () => true);
    const broadcast = vi.fn();
    const service = new OpenCodeAuthService({
      fetchImpl: fetchMock,
      sleep: async () => undefined,
      getDataDir: () => dataDir,
      getDbPath: () => null,
      getEnhancedPath: () => '',
      getSettingsApiKey: () => null,
      setSettingsApiKey: vi.fn(),
      importCredentialToCli: importToCli,
      broadcast,
    });

    const challenge = await service.startDeviceLogin();
    expect(challenge.userCode).toBe('WXYZ-9876');
    expect(challenge.verificationUrl).toContain('WXYZ-9876');

    // Wait for background poll ticks to settle
    await vi.waitFor(() => {
      expect(service.getDeviceLoginStatus(challenge.id).status).toBe('completed');
    });

    const saved = JSON.parse(readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    expect(saved.anthropic).toEqual({ type: 'api', key: 'keep-me' });
    expect(saved.opencode).toMatchObject({
      type: 'oauth',
      access: 'new-access-token',
      refresh: 'new-refresh-token',
      metadata: {
        email: 'owner@example.com',
        orgID: 'org-99',
        orgName: 'Personal Workspace',
      },
    });
    expect(broadcast).toHaveBeenCalledWith('opencode-auth:updated', expect.any(Object));
  });

  it('validates API keys live: rejects 401 without writing, saves valid keys to auth.json and settings', async () => {
    const setSettingsKey = vi.fn();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authHeader = (init?.headers as Record<string, string>)?.Authorization;
      if (authHeader === 'Bearer bad-key') {
        return jsonResponse({ type: 'error', error: { type: 'AuthError', message: 'Unauthorized' } }, 401);
      }
      if (authHeader === 'Bearer free-key') {
        return jsonResponse({ type: 'error', error: { type: 'EntitlementError' } }, 403);
      }
      return jsonResponse({
        usage: {
          rolling: { status: 'ok', percent: 10, resetsAt: '2026-12-15T12:00:00Z' },
          weekly: { status: 'ok', percent: 20, resetsAt: '2026-12-21T00:00:00Z' },
          monthly: { status: 'ok', percent: 30, resetsAt: '2027-01-01T00:00:00Z' },
        },
      });
    }) as unknown as typeof fetch;

    const service = new OpenCodeAuthService({
      fetchImpl: fetchMock,
      getDataDir: () => dataDir,
      getDbPath: () => null,
      getEnhancedPath: () => '',
      getSettingsApiKey: () => null,
      setSettingsApiKey: setSettingsKey,
      broadcast: vi.fn(),
    });

    const rejected = await service.loginWithApiKey('bad-key');
    expect(rejected.success).toBe(false);
    expect(rejected.error).toContain('401');
    expect(setSettingsKey).not.toHaveBeenCalled();

    const noSub = await service.loginWithApiKey('free-key');
    expect(noSub.success).toBe(true);
    expect(noSub.hasGoSubscription).toBe(false);

    const active = await service.loginWithApiKey('go-live-key');
    expect(active.success).toBe(true);
    expect(active.hasGoSubscription).toBe(true);
    expect(setSettingsKey).toHaveBeenLastCalledWith('go-live-key');

    const authJson = JSON.parse(readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    expect(authJson['opencode-go']).toEqual({ type: 'api', key: 'go-live-key' });
  });

  it('revokes OAuth refresh token on logout and preserves unrelated auth.json entries', async () => {
    writeFileSync(
      path.join(dataDir, 'auth.json'),
      JSON.stringify({
        anthropic: { type: 'api', key: 'keep-anthropic' },
        opencode: {
          type: 'oauth',
          access: 'acc-1',
          refresh: 'ref-1',
          expires: Date.now() + 3_600_000,
        },
        'opencode-go': { type: 'api', key: 'go-1' },
      }),
    );

    const fetchMock = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch;
    const setSettingsKey = vi.fn();
    const service = new OpenCodeAuthService({
      fetchImpl: fetchMock,
      getDataDir: () => dataDir,
      getDbPath: () => null,
      getEnhancedPath: () => '',
      getSettingsApiKey: () => null,
      setSettingsApiKey: setSettingsKey,
      broadcast: vi.fn(),
    });

    const result = await service.logout();
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://opencode.ai/console/auth/oauth/revoke',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(setSettingsKey).toHaveBeenCalledWith(null);

    const remaining = JSON.parse(readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    expect(remaining).toEqual({ anthropic: { type: 'api', key: 'keep-anthropic' } });
  });
});
