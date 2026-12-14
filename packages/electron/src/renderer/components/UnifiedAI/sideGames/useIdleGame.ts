import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { sideGameRemoteSavesAtom } from '../../../store/atoms/sideGames';

const tickMs = 250;
const saveMs = 5000;

interface IdleRules<S, A> {
  /** App-settings key the game saves under. */
  key: string;
  load: (saved: unknown, now: number) => S;
  advance: (state: S, now: number) => { state: S; away?: A };
}

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  return window.electronAPI?.invoke?.(channel, ...args) ?? Promise.resolve(undefined);
}

/**
 * Loads, runs and saves an idle game. The window the player is using writes the
 * save; other windows stop writing and adopt that save when it is broadcast, so
 * two open windows never overwrite each other's progress.
 */
export function useIdleGame<S, A>(active: boolean, rules: IdleRules<S, A>) {
  const { key } = rules;
  const [state, setState] = useState<S | null>(null);
  const [away, setAway] = useState<A>();
  const latest = useRef<S | null>(null);
  latest.current = state;
  const rulesRef = useRef(rules);
  rulesRef.current = rules;

  function save(value: S) {
    invoke('app-settings:set', key, value).catch(error =>
      console.error(`[SideGame] Failed to save ${key}`, error));
  }

  // Only the focused window writes; the rest follow its broadcasts.
  function saveIfFocused() {
    if (latest.current && document.hasFocus()) save(latest.current);
  }

  useEffect(() => {
    let cancelled = false;
    invoke('app-settings:get', key)
      .catch(error => {
        console.error(`[SideGame] Failed to load ${key}`, error);
        return undefined;
      })
      .then(saved => {
        if (cancelled) return;
        const now = Date.now();
        const result = rulesRef.current.advance(rulesRef.current.load(saved, now), now);
        setState(result.state);
        setAway(result.away);
      });
    return () => {
      cancelled = true;
      saveIfFocused();
    };
  }, [key]);

  const remote = useAtomValue(sideGameRemoteSavesAtom)[key];
  const remoteSeen = useRef(remote);
  useEffect(() => {
    if (remote === remoteSeen.current) return;
    remoteSeen.current = remote;
    const now = Date.now();
    setState(rulesRef.current.advance(rulesRef.current.load(remote, now), now).state);
  }, [remote]);

  const loaded = state !== null;
  useEffect(() => {
    if (!loaded) return;
    function onBlur() {
      if (latest.current) save(latest.current);
    }
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [loaded]);

  useEffect(() => {
    if (!active || !loaded) return;
    function tick() {
      setState(current => {
        if (!current) return current;
        const result = rulesRef.current.advance(current, Date.now());
        if (result.away) setAway(result.away);
        return result.state;
      });
    }
    tick();
    const ticker = setInterval(tick, tickMs);
    const saver = setInterval(saveIfFocused, saveMs);
    function onVisibilityChange() {
      if (document.hidden) saveIfFocused();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(ticker);
      clearInterval(saver);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      saveIfFocused();
    };
  }, [active, loaded]);

  /** Applies a player action. Purchases and resets pass `persist` to save at once. */
  function update(change: (current: S) => S, persist = false) {
    setState(current => {
      if (!current) return current;
      const next = change(current);
      if (persist && next !== current) save(next);
      return next;
    });
  }

  return { state, away, dismissAway: () => setAway(undefined), update };
}
