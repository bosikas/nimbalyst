// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { matchPhone, rootConnection, ownPhones } from '../phoneIdentity';

const phone = { id: 'n12345', owner: 42, name: 'Android' };
const peer = { ID: phone.id, UserID: 42, HostName: phone.name, Online: true, OS: 'android' };
const origin = 'https://work.example.ts.net';
const headers = {
  'x-forwarded-host': 'work.example.ts.net', 'x-forwarded-proto': 'https',
  'x-forwarded-for': '100.70.10.20', 'tailscale-user-login': 'me@example.org',
};
const identity = {
  Node: { StableID: phone.id, User: 42, Addresses: ['100.70.10.20/32', 'fd7a:115c:a1e0::2/128'] },
  UserProfile: { ID: 42, LoginName: 'me@example.org' },
};
it('only offers online Android devices belonging to the desktop owner', () => {
  expect(ownPhones({ Self: { UserID: 42 }, Peer: { one: peer, two: { ...peer, UserID: 2 },
    three: { ...peer, OS: 'linux' }, four: { ...peer, Online: false } } })).toEqual([phone]);
});
it('matches both peer addresses to the stable device and account, never the display name', async () => {
  const who = vi.fn(async () => identity);
  const check = (extra = {}) => matchPhone(phone, origin, new Headers({ ...headers, ...extra }), who);
  expect(await check()).toBe(true);
  expect(await check({ 'x-forwarded-for': 'fd7a:115c:a1e0::2' })).toBe(true);
  expect(await check({ 'x-forwarded-for': '100.70.10.21' })).toBe(false);
  expect(await check({ 'tailscale-user-login': 'another@example.org' })).toBe(false);
  expect(await check({ 'tailscale-funnel-request': '?1' })).toBe(false);
  expect(await check({ 'x-forwarded-proto': 'http' })).toBe(false);
  expect(await check({ 'x-forwarded-host': 'other.example.ts.net' })).toBe(false);
  expect(await check({ 'x-forwarded-for': '100.70.10.20, 100.70.10.21' })).toBe(false);
  who.mockResolvedValueOnce({ ...identity, Node: { ...identity.Node, StableID: 'other' } });
  expect(await check()).toBe(false);
  who.mockResolvedValueOnce({ ...identity, Node: { ...identity.Node, User: 74 } });
  expect(await check()).toBe(false);
  who.mockRejectedValueOnce(Error('offline'));
  expect(await check()).toBe(false);
});
it('only accepts a matching privileged loopback connection, never unverified forwarded headers', () => {
  const row = '  1: 0100007F:C350 0100007F:45CA 01 00000000:00000000 00:00000000 00000000 0 0 453';
  expect(rootConnection(row, 50000, 17866)).toBe(true);
  expect(rootConnection(row, 50001, 17866)).toBe(false);
  expect(rootConnection(row.replace(' 0 0 ', ' 1000 0 '), 50000, 17866)).toBe(false);
});
