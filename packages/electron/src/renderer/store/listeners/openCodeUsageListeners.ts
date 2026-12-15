/**
 * Centralized IPC listeners for OpenCode Go usage tracking and auth updates.
 *
 * Follows docs/IPC_LISTENERS.md:
 * - Components NEVER subscribe to IPC events directly
 * - Central listeners update Jotai atoms
 * - Components read atoms
 */

import { store } from '../index';
import {
  openCodeAuthVersionAtom,
  openCodeUsageAtom,
  type OpenCodeUsageData,
} from '../atoms/openCodeUsageAtoms';

export function initOpenCodeUsageListeners(): () => void {
  const cleanups: Array<() => void> = [];

  const handleUsageUpdate = (data: OpenCodeUsageData | null) => {
    store.set(openCodeUsageAtom, data);
  };

  const handleAuthUpdate = () => {
    store.set(openCodeAuthVersionAtom, (version) => version + 1);
  };

  cleanups.push(
    window.electronAPI.on('opencode-usage:update', handleUsageUpdate),
    window.electronAPI.on('opencode-auth:updated', handleAuthUpdate),
  );

  // Fetch initial usage data on startup
  window.electronAPI.invoke('opencode-usage:get').then((data: OpenCodeUsageData | null) => {
    if (data !== undefined) {
      store.set(openCodeUsageAtom, data);
    }
  }).catch((error: Error) => {
    console.error('[OpenCodeUsageListeners] Failed to get initial usage:', error);
  });

  return () => {
    cleanups.forEach((fn) => fn?.());
  };
}

export async function recordOpenCodeActivity(): Promise<void> {
  try {
    await window.electronAPI.invoke('opencode-usage:activity');
  } catch (error) {
    console.error('[OpenCodeUsageListeners] Failed to record activity:', error);
  }
}

export async function refreshOpenCodeUsage(): Promise<OpenCodeUsageData | null> {
  try {
    const data = await window.electronAPI.invoke('opencode-usage:refresh') as OpenCodeUsageData | null;
    store.set(openCodeUsageAtom, data ?? null);
    return data ?? null;
  } catch (error) {
    console.error('[OpenCodeUsageListeners] Failed to refresh usage:', error);
    return null;
  }
}
