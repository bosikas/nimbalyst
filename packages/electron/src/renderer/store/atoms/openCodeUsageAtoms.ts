/**
 * Atoms for OpenCode Go usage tracking and authentication state version.
 */

import { atom } from 'jotai';
import type { OpenCodeUsageData } from '../../../shared/openCodeUsage';
import { formatResetTime } from './claudeUsageAtoms';

export { formatResetTime };
export type { OpenCodeUsageData };

export const openCodeUsageAtom = atom<OpenCodeUsageData | null>(null);

/**
 * Counter bumped whenever OpenCode auth state changes (`opencode-auth:updated`).
 * Settings panels read this counter instead of subscribing to IPC directly.
 */
export const openCodeAuthVersionAtom = atom(0);

export function openCodeUsageColor(utilization: number): 'green' | 'yellow' | 'red' {
  if (utilization >= 80) return 'red';
  if (utilization >= 50) return 'yellow';
  return 'green';
}

export const openCodeUsageAvailableAtom = atom((get) => {
  const usage = get(openCodeUsageAtom);
  if (!usage) return false;
  if (usage.error || usage.authRequired || usage.notSubscribed) return true;
  if (usage.limitsAvailable) return true;
  return Boolean(
    usage.rolling.utilization > 0 ||
    usage.weekly.utilization > 0 ||
    usage.monthly.utilization > 0 ||
    usage.rolling.resetsAt ||
    usage.weekly.resetsAt ||
    usage.monthly.resetsAt
  );
});

export const openCodeUsageRollingColorAtom = atom((get) => {
  const usage = get(openCodeUsageAtom);
  if (!usage || !usage.limitsAvailable) return 'muted';
  return openCodeUsageColor(usage.rolling.utilization);
});

export const openCodeUsageWeeklyColorAtom = atom((get) => {
  const usage = get(openCodeUsageAtom);
  if (!usage || !usage.limitsAvailable) return 'muted';
  return openCodeUsageColor(usage.weekly.utilization);
});

export const openCodeUsageMonthlyColorAtom = atom((get) => {
  const usage = get(openCodeUsageAtom);
  if (!usage || !usage.limitsAvailable) return 'muted';
  return openCodeUsageColor(usage.monthly.utilization);
});
