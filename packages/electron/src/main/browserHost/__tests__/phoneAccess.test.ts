// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createPhoneAccess, parseTailscale, trustedLogin } from '../phoneAccess';

const origin = 'https://work.example.ts.net';
it('revalidates the chosen device against live peers and can revoke it without disabling Serve', async () => {
  const { host, ops } = setup();
  const phone = { id: 'my-phone', name: 'Android', owner: 25 };
  host.origin = origin;
  const managed = { ...host, trustedPhone: undefined as typeof phone | undefined,
    change: vi.fn(async (_url?: string, selected?: typeof phone) => { managed.trustedPhone = selected; }) };
  const run = createPhoneAccess(managed, { ...ops, read: async () => ({ origin, state: 'on', phones: [phone] }) });
  await expect(run({ trust: 'stale-id' })).rejects.toThrow('Refresh');
  expect(managed.change).not.toHaveBeenCalled();
  expect((await run({ trust: phone.id })).trustedPhone).toEqual(phone);
  expect((await run('forget')).trustedPhone).toBeUndefined();
  expect(ops.serve).not.toHaveBeenCalled();
});
const running = { BackendState: 'Running', Self: { DNSName: 'work.example.ts.net.' } };
const own = { Web: { 'work.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:17866' } } } },
  TCP: { 443: { HTTPS: true } } };
function setup() {
  const change = vi.fn(async (url?: string) => { host.origin = url; });
  const host = { workspace: 'Aifredas', port: 17866, origin: undefined as string | undefined, change, token: () => 'secret' };
  const ops = {
    read: vi.fn(async () => parseTailscale(running, {}, host.port)),
    login: vi.fn(async () => {}), serve: vi.fn(async () => {}), reveal: vi.fn(async () => {}),
  };
  return { host, ops, run: createPhoneAccess(host, ops) };
}

it('only enables an exact private address and reveals the token through a separate desktop action', async () => {
  const { host, ops, run } = setup();
  ops.serve.mockImplementationOnce(async () => {
    expect(host.origin).toBe(origin);
    ops.read.mockResolvedValue(parseTailscale(running, own, host.port));
  });
  const status = await run('enable');
  expect(status).toMatchObject({ state: 'on', origin });
  expect(JSON.stringify(status)).not.toContain('secret');
  expect(ops.reveal).not.toHaveBeenCalled();
  await run('token');
  expect(ops.reveal).toHaveBeenCalledWith('secret');
  await run('disable');
  expect(host.change).toHaveBeenLastCalledWith(undefined);
  expect(ops.serve).toHaveBeenLastCalledWith(false, 17866);
});

it('never changes another proxy, nested route or public Funnel', async () => {
  for (const routes of [
    { ...own, AllowFunnel: { 'work.example.ts.net:443': true } },
    { TCP: { 443: { HTTPS: true } } },
    { ...own, Web: { 'work.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:17864' } } } } },
    { ...own, Web: { 'work.example.ts.net:443': { Handlers: { ...own.Web['work.example.ts.net:443'].Handlers, '/extra': {} } } } },
  ]) {
    const { host, ops, run } = setup();
    ops.read.mockResolvedValue(parseTailscale(running, routes, host.port));
    expect((await run('status')).state).toBe('blocked');
    await expect(run('enable')).rejects.toThrow();
    await expect(run('token')).rejects.toThrow();
    expect(ops.serve).not.toHaveBeenCalled();
    expect(host.change).not.toHaveBeenCalled();
  }
});

it('revokes local access when enabling Serve fails or Tailscale goes offline', async () => {
  const { host, ops, run } = setup();
  ops.serve.mockRejectedValue(new Error('Cancelled'));
  await expect(run('enable')).rejects.toThrow('Cancelled');
  expect(host.origin).toBeUndefined();
  host.origin = origin;
  ops.read.mockResolvedValue(parseTailscale({ BackendState: 'NeedsLogin' }, {}, host.port));
  await run('disable');
  expect(host.origin).toBeUndefined();
  expect(ops.serve).toHaveBeenCalledTimes(1);
});

it('only opens Tailscale sign-in links and rejects invalid tailnet names', () => {
  expect(trustedLogin('go to https://login.tailscale.com/a/abc123\n')).toBe('https://login.tailscale.com/a/abc123');
  expect(trustedLogin('https://login.tailscale.com.evil/a/abc')).toBeUndefined();
  expect(trustedLogin('https://evil.com/login.tailscale.com/a/abc')).toBeUndefined();
  expect(parseTailscale({ ...running, Self: { DNSName: 'x.example.ts.net.fake' } }, {}, 17866).state).toBe('blocked');
});
