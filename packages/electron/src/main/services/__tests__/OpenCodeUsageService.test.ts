// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { OpenCodeAuthService, type ResolvedOpenCodeCredential } from '../OpenCodeAuthService';
import {
  OpenCodeUsageServiceImpl,
  parseOpenCodeConsoleGoStatus,
  parseOpenCodeGoUsageResponse,
} from '../OpenCodeUsageService';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('OpenCodeUsageService', () => {
  it('parses official /zen/go/v1/usage response and clamps rate-limited windows to 100%', () => {
    const parsed = parseOpenCodeGoUsageResponse(
      {
        usage: {
          rolling: { status: 'rate-limited', percent: 98, resetsAt: '2026-12-15T14:00:00Z' },
          weekly: { status: 'ok', percent: 42.5, resetsAt: '2026-12-21T00:00:00Z' },
          monthly: { status: 'ok', percent: 18, resetsAt: '2027-01-01T00:00:00Z' },
        },
      },
      1_700_000_000_000,
    );

    expect(parsed.rolling).toEqual({
      utilization: 100,
      resetsAt: '2026-12-15T14:00:00.000Z',
      status: 'rate-limited',
    });
    expect(parsed.weekly.utilization).toBe(42.5);
    expect(parsed.monthly.utilization).toBe(18);
    expect(parsed.limitsAvailable).toBe(true);
  });

  it('parses Console /api/go/status microCents meters and returns null when unsubscribed', () => {
    expect(parseOpenCodeConsoleGoStatus({ access: null })).toBeNull();

    const parsed = parseOpenCodeConsoleGoStatus({
      access: {
        startsAt: '2026-12-01T00:00:00Z',
        endsAt: '2027-01-01T00:00:00Z',
        meters: {
          fiveHour: { limitMicroCents: 1_000_000, usedMicroCents: 250_000, resetsAt: '2026-12-15T12:00:00Z' },
          week: { limitMicroCents: 2_000_000, usedMicroCents: 1_000_000, resetsAt: '2026-12-21T00:00:00Z' },
          month: { limitMicroCents: 5_000_000, usedMicroCents: 1_500_000, resetsAt: '2027-01-01T00:00:00Z' },
        },
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.rolling.utilization).toBe(25);
    expect(parsed?.weekly.utilization).toBe(50);
    expect(parsed?.monthly.utilization).toBe(30);
    expect(parsed?.monthly.startsAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('hides the indicator when unauthenticated and OpenCode is neither installed nor enabled', async () => {
    const auth = new OpenCodeAuthService({
      getDataDir: () => '/nonexistent-opencode-dir',
      getDbPath: () => null,
      getEnhancedPath: () => '',
      getSettingsApiKey: () => null,
    });
    const service = new OpenCodeUsageServiceImpl({
      authService: auth,
      isProviderEnabled: () => false,
      broadcast: vi.fn(),
    });
    expect(await service.refresh()).toBeNull();
  });

  it('returns authRequired when OpenCode is enabled without credentials', async () => {
    const auth = new OpenCodeAuthService({
      getDataDir: () => '/nonexistent-opencode-dir',
      getDbPath: () => null,
      getEnhancedPath: () => '',
      getSettingsApiKey: () => null,
    });
    const service = new OpenCodeUsageServiceImpl({
      authService: auth,
      isProviderEnabled: () => true,
      broadcast: vi.fn(),
    });
    const result = await service.refresh();
    expect(result).toMatchObject({ authRequired: true, limitsAvailable: false });
  });

  it('retries once after OAuth token refresh on 401 and records weekly history', async () => {
    const initialCred: ResolvedOpenCodeCredential = {
      type: 'oauth',
      token: 'stale-token',
      refreshToken: 'refresh-1',
      orgId: 'org-7',
      orgName: 'Team',
      email: 'a@b.com',
      server: 'https://opencode.ai/console',
      source: 'auth-json',
    };
    const freshCred: ResolvedOpenCodeCredential = { ...initialCred, token: 'fresh-token' };

    const authStub = {
      onAuthChanged: () => () => undefined,
      resolveUsableCredential: vi.fn(async () => initialCred),
      refreshOAuthCredential: vi.fn(async () => freshCred),
      resolveExecutable: () => '/usr/bin/opencode',
    } as unknown as OpenCodeAuthService;

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      if (headers.Authorization === 'Bearer stale-token') {
        return jsonResponse({ type: 'error', error: { type: 'AuthError' } }, 401);
      }
      expect(headers['x-opencode-org-id']).toBe('org-7');
      return jsonResponse({
        usage: {
          rolling: { status: 'ok', percent: 33, resetsAt: '2026-12-15T15:00:00Z' },
          weekly: { status: 'ok', percent: 61, resetsAt: '2026-12-21T00:00:00Z' },
          monthly: { status: 'ok', percent: 29, resetsAt: '2027-01-01T00:00:00Z' },
        },
      });
    }) as unknown as typeof fetch;

    const recordHistory = vi.fn(async () => [
      { meter: 'opencode:weekly', label: 'Weekly', utilization: 61, resetsAt: '2026-12-21T00:00:00.000Z', lastSeenAt: 1000 },
    ]);

    const service = new OpenCodeUsageServiceImpl({
      authService: authStub,
      fetchImpl: fetchMock,
      recordHistory,
      broadcast: vi.fn(),
    });

    const usage = await service.refresh();
    expect(authStub.refreshOAuthCredential).toHaveBeenCalledTimes(1);
    expect(usage?.limitsAvailable).toBe(true);
    expect(usage?.rolling.utilization).toBe(33);
    expect(usage?.account?.orgName).toBe('Team');
    expect(usage?.weeklyHistory).toHaveLength(1);
    expect(recordHistory).toHaveBeenCalledWith(
      [expect.objectContaining({ meter: 'opencode:weekly', utilization: 61 })],
      expect.any(Number),
    );
  });

  it('surfaces notSubscribed on 403 EntitlementError', async () => {
    const cred: ResolvedOpenCodeCredential = {
      type: 'apikey',
      token: 'api-key-no-go',
      server: 'https://opencode.ai/console',
      source: 'auth-json',
    };
    const authStub = {
      onAuthChanged: () => () => undefined,
      resolveUsableCredential: vi.fn(async () => cred),
      refreshOAuthCredential: vi.fn(async () => null),
      resolveExecutable: () => '/usr/bin/opencode',
    } as unknown as OpenCodeAuthService;

    const fetchMock = vi.fn(async () =>
      jsonResponse({ type: 'error', error: { type: 'EntitlementError' } }, 403)
    ) as unknown as typeof fetch;

    const service = new OpenCodeUsageServiceImpl({
      authService: authStub,
      fetchImpl: fetchMock,
      broadcast: vi.fn(),
    });

    const usage = await service.refresh();
    expect(usage).toMatchObject({ notSubscribed: true, limitsAvailable: false });
  });
});
