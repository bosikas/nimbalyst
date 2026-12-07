// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSessionStoreFixture } from '../../../adapters/__tests__/sessionStoreFixture';
import type { SessionStore } from '../../../adapters/sessionStore';
import { FrozenSessionDirectives } from '../sessionDirective';

const getSession = vi.fn<SessionStore['get']>();
registerSessionStoreFixture(getSession);

describe('frozen instruction selection', () => {
  beforeEach(() => getSession.mockReset());
  it('keeps the custom profile, existing directive and exclusion stable together', async () => {
    getSession.mockResolvedValue({ metadata: {
      sessionDirective: 'Report to the owner.', skipDefaultInstructions: true,
      instructionSnapshot: { path: '/profiles/review.md', content: 'Review only.' },
    } } as any);
    const frozen = new FrozenSessionDirectives();
    expect(await frozen.get('review')).toContain('Review only.');
    getSession.mockResolvedValue({ metadata: { sessionDirective: 'Changed', skipDefaultInstructions: false } } as any);
    expect(await frozen.skipsDefaults('review')).toBe(true);
    expect(await frozen.get('review')).toBe('Report to the owner.\n\nSession instruction file: /profiles/review.md\nReview only.');
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(await new FrozenSessionDirectives().get('other')).toBe('Changed');
  });
  it('blocks failed reads instead of silently loading excluded default files, then permits retry', async () => {
    getSession.mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValue({ metadata: { skipDefaultInstructions: true } } as any);
    const frozen = new FrozenSessionDirectives();
    await expect(frozen.get('review')).rejects.toThrow('storage unavailable');
    expect(await frozen.skipsDefaults('review')).toBe(true);
    expect(await frozen.skipsDefaults()).toBe(false);
  });
  it('reads the startup limits and ignores malformed ones', async () => {
    getSession.mockResolvedValue({ metadata: {
      guidanceProfile: 'worker', mcpServerAllowlist: ['nimbalyst-awm', 7], skillAllowlist: ['deliver'],
    } } as any);
    expect(await new FrozenSessionDirectives().selection('lean')).toMatchObject({
      guidanceProfile: 'worker', mcpServers: ['nimbalyst-awm'], skillAllowlist: ['deliver'],
    });
    getSession.mockResolvedValue({ metadata: { guidanceProfile: 'owner', mcpServerAllowlist: 'all' } } as any);
    const plain = await new FrozenSessionDirectives().selection('plain');
    expect(plain.guidanceProfile).toBeUndefined();
    expect(plain.mcpServers).toBeUndefined();
    expect(plain.skillAllowlist).toBeUndefined();
  });

  it('reads AWM role skills for Antigravity without trusting arbitrary owner metadata', async () => {
    getSession.mockResolvedValue({
      provider: 'antigravity-acp',
      metadata: {
        sessionOwner: { extensionId: 'com.marius.awm' },
        ownerMetadata: { awm: { skills: ['pr-review'] } },
      },
    } as any);
    expect(await new FrozenSessionDirectives().selection('review')).toMatchObject({ skillAllowlist: ['pr-review'] });
    getSession.mockResolvedValue({
      provider: 'antigravity-acp',
      metadata: {
        sessionOwner: { extensionId: 'com.example.other' },
        ownerMetadata: { awm: { skills: ['other'] } },
      },
    } as any);
    expect((await new FrozenSessionDirectives().selection('other')).skillAllowlist).toBeUndefined();
  });

  it('tells Codex which skills the role can load', async () => {
    getSession.mockResolvedValue({
      provider: 'openai-codex',
      metadata: { sessionOwner: { extensionId: 'com.marius.awm' }, ownerMetadata: { awm: { skills: ['audit'] } } },
    } as any);
    expect(await new FrozenSessionDirectives().selection('fixer')).toMatchObject({
      skillAllowlist: ['audit'], directive: 'Allowed skills for this session: audit.',
    });
  });
});
