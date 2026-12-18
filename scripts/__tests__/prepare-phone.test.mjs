import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneConfig } from '../prepare-phone.mjs';

const base = { workspacePath: '/test', auth: 'loopback' };
test('preserves local access and issues a separate private token for each new config', () => {
  const entries = phoneConfig(base, '/test');
  assert.deepEqual(entries[0], base);
  assert.equal(entries[1].auth, undefined);
  assert.equal(entries[1].port, 17866);
  assert.equal(entries[1].managePhone, true);
  assert.equal(entries[1].phoneOrigin, undefined);
  assert.match(entries[1].token, /^[0-9a-f]{64}$/);
  assert.notEqual(entries[1].token, phoneConfig([base], '/test')[1].token);
  assert.throws(() => phoneConfig(entries, '/test'), /already configured/);
});
