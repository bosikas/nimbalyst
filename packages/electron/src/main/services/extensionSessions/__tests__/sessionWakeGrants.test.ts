// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { issueSessionWakeGrant, consumeSessionWakeGrant, revokeSessionWakeGrant, deliverSessionWake, observeWakeGrants } from '../sessionWakeGrants';

const scope = { extensionId: 'com.example.ci', workspacePath: '/workspace' };

describe('session wake grants', () => {
  it('counts a redeemed grant until delivery finishes and keeps its token private', async () => {
    const token = issueSessionWakeGrant(scope, 'session-live');
    const ids = new Set(['session-live']);
    await deliverSessionWake(scope, token, async () => {
      expect(observeWakeGrants(scope.workspacePath, ids)).toEqual(['session-live']);
      expect(observeWakeGrants('/elsewhere', ids)).toEqual([]);
      expect(() => consumeSessionWakeGrant(scope, token)).toThrow();
    });
    expect(observeWakeGrants(scope.workspacePath, ids)).toEqual([]);
  });
  it('allows one callback only, without allowing another extension or workspace to consume it', () => {
    const token = issueSessionWakeGrant(scope, 'session-1');
    expect(() => consumeSessionWakeGrant({ ...scope, extensionId: 'other' }, token)).toThrow(/Invalid/);
    expect(() => consumeSessionWakeGrant({ ...scope, workspacePath: '/other' }, token)).toThrow(/Invalid/);
    expect(consumeSessionWakeGrant(scope, token)).toBe('session-1');
    expect(() => consumeSessionWakeGrant(scope, token)).toThrow(/Invalid/);
  });

  it('revokes canceled watches and expires grants after 24 hours', () => {
    const token = issueSessionWakeGrant(scope, 'session-1');
    revokeSessionWakeGrant(scope, token);
    expect(() => consumeSessionWakeGrant(scope, token)).toThrow(/Invalid/);
    const expired = issueSessionWakeGrant(scope, 'session-1', 0);
    expect(() => consumeSessionWakeGrant(scope, expired, 24 * 60 * 60 * 1000)).toThrow(/Invalid/);
  });
});
