/**
 * Cross-window sync for the idle games in the chat game panel.
 *
 * Idle games save through the generic `app-settings:set` store, which
 * broadcasts `app-settings:changed` to every OTHER window. Mirroring those
 * saves into `sideGameRemoteSavesAtom` lets an open game in another window
 * adopt the newest progress instead of overwriting it with its own copy.
 */
import { store } from '@nimbalyst/runtime/store';
import { sideGameRemoteSavesAtom } from '../atoms/sideGames';
import { deepDrillSettingsKey } from '../../components/UnifiedAI/sideGames/deepDrill';
import { spireSiegeSettingsKey } from '../../components/UnifiedAI/sideGames/spireSiege';
import { littleAutomatonSettingsKey } from '../../components/UnifiedAI/sideGames/littleAutomaton';

const saveKeys = new Set([deepDrillSettingsKey, spireSiegeSettingsKey, littleAutomatonSettingsKey]);
let listenerRegistered = false;

/** Subscribe once to `app-settings:changed`. Later calls are no-ops. */
export function registerSideGameSaveListener(): void {
  if (listenerRegistered) return;
  if (typeof window === 'undefined' || !window.electronAPI?.onAppSettingsChanged) return;
  listenerRegistered = true;
  window.electronAPI.onAppSettingsChanged(({ key, value }) => {
    if (saveKeys.has(key)) store.set(sideGameRemoteSavesAtom, prev => ({ ...prev, [key]: value }));
  });
}
