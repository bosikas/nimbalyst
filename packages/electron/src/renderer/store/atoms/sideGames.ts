import { atom } from 'jotai';

/** Whether the chat game panel is open. Shared by every session in the window. */
export const sideGameOpenAtom = atom(false);

/** The game chosen in the chat game panel, kept while switching sessions. */
export const sideGameSelectedAtom = atom<string | null>(null);

/**
 * The newest save of each idle game written by another window, keyed by its
 * app-settings key. Filled by `sideGameSaveListeners`; idle games adopt it so
 * every window shows the same progress.
 */
export const sideGameRemoteSavesAtom = atom<Record<string, unknown>>({});
