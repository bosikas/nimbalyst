import { MistralVibeProvider } from '@nimbalyst/runtime/ai/server';
import type { VibeUsageData } from '../../shared/browserHost';

const pollingIntervalMs = 60_000;
const staleGraceMs = 5 * 60_000;
let cached: { usage: NonNullable<VibeUsageData>; expiresAt: number } | undefined;
let refreshedAt: number | undefined;
let pending: Promise<VibeUsageData> | undefined;

export function readVibeUsage(refresh = false): Promise<VibeUsageData> {
  if (pending) return pending;
  const now = Date.now();
  if (!refresh && refreshedAt !== undefined && (!cached || now < cached.expiresAt)) {
    // Each probe starts an isolated ACP session. Desktop and browser polls
    // can share the last reading until expiry while Vibe is idle.
    const interval = MistralVibeProvider.hasActivitySince(refreshedAt) ? pollingIntervalMs : staleGraceMs;
    if (now - refreshedAt < interval) return Promise.resolve(cached?.usage ?? null);
  }
  pending = MistralVibeProvider.readAccountUsage().catch(() => null).then((usage) => {
    refreshedAt = now;
    if (usage) {
      const resetAt = usage.resetsAt === null ? Infinity : Date.parse(usage.resetsAt);
      cached = { usage, expiresAt: Math.min(refreshedAt + staleGraceMs, resetAt) };
    }
    if (cached && Date.now() >= cached.expiresAt) cached = undefined;
    return cached?.usage ?? null;
  }).finally(() => { pending = undefined; });
  return pending;
}
