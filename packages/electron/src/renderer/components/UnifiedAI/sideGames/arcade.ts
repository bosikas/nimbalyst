import { useEffect, useEffectEvent, type RefObject } from 'react';

export const arenaWidth = 320;
export const arenaHeight = 240;
export type ArcadePhase = 'ready' | 'playing' | 'paused' | 'finished';

export function boardPoint(x: number, y: number) {
  return { left: `${100 * x / arenaWidth}%`, top: `${100 * y / arenaHeight}%` };
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function useArcadeFrames(
  arena: RefObject<HTMLElement | null>,
  playing: boolean,
  active: boolean,
  step: (seconds: number) => void,
  pause: () => void,
) {
  const onStep = useEffectEvent(step);
  const onPause = useEffectEvent(pause);

  useEffect(() => {
    if (!playing) return;
    if (!active || document.hidden) {
      onPause();
      return;
    }

    let frame: number;
    let previous: number | undefined;
    function tick(now: number) {
      if (previous !== undefined) onStep(Math.min((now - previous) / 1000, 0.035));
      previous = now;
      frame = requestAnimationFrame(tick);
    }

    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === 0 || entry.contentRect.height === 0) onPause();
    });
    if (arena.current) observer.observe(arena.current);

    function onVisibilityChange() {
      if (document.hidden) onPause();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    frame = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, arena, playing]);
}
