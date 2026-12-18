import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneConfig } from '../prepare-phone.mjs';

const base = { workspacePath: '/test', auth: 'loopback' };
const running = { BackendState: 'Running', Self: { DNSName: 'host.example.ts.net.' } };

test('preserves local access and issues a separate private token for each new config', () => {
  const entries = phoneConfig(base, '/test', running);
  assert.deepEqual(entries[0], base);
  assert.equal(entries[1].auth, undefined);
  assert.equal(entries[1].port, 17866);
  assert.equal(entries[1].phoneOrigin, 'https://host.example.ts.net');
  assert.match(entries[1].token, /^[0-9a-f]{64}$/);
  assert.notEqual(entries[1].token, phoneConfig([base], '/test', running)[1].token);
  assert.throws(() => phoneConfig(entries, '/test', running), /already configured/);
});

test('requires a logged-in tailnet with a private DNS name', () => {
  assert.throws(() => phoneConfig(base, '/test', { ...running, BackendState: 'NeedsLogin' }), /Sign in/);
  assert.throws(() => phoneConfig(base, '/test', { ...running, Self: { DNSName: 'public.net' } }), /Sign in/);
});
