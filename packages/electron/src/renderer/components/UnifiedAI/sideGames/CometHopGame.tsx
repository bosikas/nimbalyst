import React, { useEffect, useRef, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

type Lane = 'left' | 'right';
type Phase = 'ready' | 'playing' | 'paused' | 'crashed';

interface Flight {
  phase: Phase;
  lane: Lane;
  cometLane: Lane;
  position: number;
  score: number;
  best: number;
}

const initialFlight: Flight = {
  phase: 'ready', lane: 'left', cometLane: 'left', position: 0, score: 0, best: 0,
};
const shipPosition = 80;
const collisionRadius = 9;

function randomLane(): Lane {
  return Math.random() < 0.5 ? 'left' : 'right';
}

function advance(flight: Flight, seconds: number, nextLane: Lane): Flight {
  if (flight.phase !== 'playing') return flight;
  const speed = 64 + Math.min(flight.score * 7, 126);
  const position = flight.position + speed * seconds;

  if (flight.lane === flight.cometLane &&
      position >= shipPosition - collisionRadius && flight.position <= shipPosition + collisionRadius) {
    return { ...flight, phase: 'crashed', position };
  }
  if (position < 100) return { ...flight, position };

  const score = flight.score + 1;
  return { ...flight, cometLane: nextLane, position: 0, score, best: Math.max(score, flight.best) };
}

export function CometHopGame({ active }: { active: boolean }) {
  const [flight, setFlight] = useState(initialFlight);
  const arena = useRef<HTMLButtonElement>(null);
  const { phase } = flight;

  useEffect(() => {
    if (phase !== 'playing') return;

    function pause() {
      setFlight(current => current.phase === 'playing' ? { ...current, phase: 'paused' } : current);
    }
    if (!active) {
      pause();
      return;
    }

    let frame: number;
    let previous: number | undefined;
    function tick(now: number) {
      if (previous !== undefined) {
        const seconds = Math.min((now - previous) / 1000, 0.05);
        const nextLane = randomLane();
        setFlight(current => advance(current, seconds, nextLane));
      }
      previous = now;
      frame = requestAnimationFrame(tick);
    }

    // Container queries can hide the arena while this game is still selected.
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === 0 || entry.contentRect.height === 0) pause();
    });
    if (arena.current) observer.observe(arena.current);
    function onVisibilityChange() {
      if (document.hidden) pause();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, phase]);

  function act() {
    const cometLane = randomLane();
    setFlight(current => {
      switch (current.phase) {
        case 'ready':
        case 'crashed':
          return { ...initialFlight, cometLane, phase: 'playing', best: current.best };
        case 'paused':
          return { ...current, phase: 'playing' };
        case 'playing':
          return { ...current, lane: current.lane === 'left' ? 'right' : 'left' };
      }
    });
  }

  const action = {
    ready: 'Start run',
    playing: 'Swap lanes',
    paused: 'Resume run',
    crashed: 'Try again',
  }[phase];

  return (
    <div className="comet-hop-game">
      <p>Click or press Space to swap lanes.</p>
      <button ref={arena} type="button" className="comet-hop-arena" onClick={act} aria-label={action}>
        <span className="comet-hop-ship" data-lane={flight.lane} style={{ top: `${shipPosition}%` }} aria-hidden="true">
          <MaterialSymbol icon="navigation" size={25} fill />
        </span>
        {phase !== 'ready' && (
          <span className="comet-hop-comet" data-lane={flight.cometLane}
            style={{ top: `${flight.position}%` }} aria-hidden="true" />
        )}
        {phase !== 'playing' && (
          <span className="comet-hop-message" aria-hidden="true">
            {phase === 'crashed' && <strong>Crash!</strong>}
            {action}
          </span>
        )}
      </button>
      <div className="comet-hop-footer">
        <p className="session-side-game-status" role="status">
          {phase === 'crashed' && <span className="sr-only">Crash! </span>}
          Score {flight.score} · Best {flight.best}
        </p>
        <button type="button" className="session-side-game-reset"
          aria-label={phase === 'paused' ? 'Resume' : 'Pause'}
          disabled={phase === 'ready' || phase === 'crashed'}
          onClick={() => setFlight(current => ({
            ...current, phase: current.phase === 'playing' ? 'paused' : 'playing',
          }))}>
          <MaterialSymbol icon={phase === 'paused' ? 'play_arrow' : 'pause'} size={16} />
        </button>
      </div>
    </div>
  );
}
