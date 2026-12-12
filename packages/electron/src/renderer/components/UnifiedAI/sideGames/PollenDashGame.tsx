import React, { useRef, useState } from 'react';
import { clamp, useArcadeFrames, type ArcadePhase } from './arcade';

type Point = { x: number; y: number };
const size = 300;
const duration = 30;
const comboWindow = 1.25;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const spots = Array.from({ length: 16 }, (_, i) => ({
  x: 42 + (i % 4) * 72, y: 42 + Math.floor(i / 4) * 72,
}));

function meadow(best = 0) {
  return {
    phase: 'ready' as ArcadePhase, bee: { x: 150, y: 150 }, flowers: [0, 7, 9, 14],
    time: duration, flight: 0, score: 0, best, combo: 0, hit: 0, reward: 0,
  };
}

function bugs(flight: number) {
  return [
    { x: 150 + 128 * Math.cos(flight * 1.6), y: 83 + 32 * Math.cos(flight * 2) },
    { x: 150 - 128 * Math.cos(flight * 1.3), y: 217 - 32 * Math.cos(flight * 2) },
  ];
}

function fly(game: ReturnType<typeof meadow>, target: Point | null, keys: Set<string>, dt: number, random: number) {
  if (game.phase !== 'playing') return game;
  const dx = target ? target.x - game.bee.x : Number(keys.has('ArrowRight')) - Number(keys.has('ArrowLeft'));
  const dy = target ? target.y - game.bee.y : Number(keys.has('ArrowDown')) - Number(keys.has('ArrowUp'));
  const stride = dt * 178 / (Math.hypot(dx, dy) || 1);
  const step = target ? Math.min(1, stride) : stride;
  const bee = {
    x: clamp(game.bee.x + dx * step, 12, size - 12),
    y: clamp(game.bee.y + dy * step, 12, size - 12),
  };
  const flight = game.flight + dt;
  const next = { ...game, bee, flight, time: game.time - dt, hit: Math.max(0, game.hit - dt),
    combo: Math.max(0, game.combo - dt) };
  const flower = game.flowers.find(index => distance(bee, spots[index]) < 22);
  if (!next.hit && bugs(flight).some(bug => distance(bee, bug) < 20)) {
    next.time -= 2;
    next.hit = 1.4;
    next.combo = 0;
  } else if (flower !== undefined) {
    const free = spots.map((_, i) => i).filter(i => !game.flowers.includes(i));
    const replacement = free[Math.floor(random * free.length)];
    next.flowers = game.flowers.map(i => i === flower ? replacement : i);
    next.reward = next.combo ? Math.min(game.reward + 1, 5) : 1;
    next.combo = comboWindow;
    next.score += next.reward;
    next.best = Math.max(next.score, game.best);
  }
  if (next.time <= 0) {
    next.time = 0;
    next.phase = 'finished';
  }
  return next;
}

export function PollenDashGame({ active }: { active: boolean }) {
  const [game, setGame] = useState(meadow);
  const arena = useRef<HTMLButtonElement>(null);
  const target = useRef<Point | null>(null);
  const keys = useRef(new Set<string>());
  const playing = game.phase === 'playing';

  function stopSteering() {
    keys.current.clear();
    target.current = null;
  }

  function pause() {
    stopSteering();
    setGame(current => current.phase === 'playing' ? { ...current, phase: 'paused' } : current);
  }

  useArcadeFrames(arena, playing, active, seconds => {
    const destination = target.current;
    const held = new Set(keys.current);
    const random = Math.random();
    setGame(current => fly(current, destination, held, seconds, random));
  }, pause);

  const action = { ready: 'Start dash', paused: 'Resume dash', playing: 'Pause', finished: 'Try again' }[game.phase];
  return (
    <div className="pollen-dash-game">
      <p className="arcade-help">Steer with the pointer or arrows. Chain flowers for up to 5 points each. Beetles cost 2 seconds. Click to pause.</p>
      <button type="button" ref={arena} className="arcade-arena pollen-dash-arena" aria-label={action}
        onClick={() => {
          if (playing) pause();
          else setGame({ ...(game.phase === 'finished' ? meadow(game.best) : game), phase: 'playing' });
        }}
        onPointerMove={event => {
          if (!playing) return;
          const box = event.currentTarget.getBoundingClientRect();
          target.current = { x: (event.clientX - box.left) * size / box.width, y: (event.clientY - box.top) * size / box.height };
          keys.current.clear();
        }}
        onKeyDown={event => {
          if (!playing || !event.key.startsWith('Arrow')) return;
          event.preventDefault();
          event.stopPropagation();
          target.current = null;
          keys.current.add(event.key);
        }}
        onKeyUp={event => keys.current.delete(event.key)} onBlur={stopSteering}>
        <svg viewBox="0 0 300 300" aria-hidden="true">
          <rect x="5" y="4" height="4" rx="2" width={290 * game.time / duration}
            fill={game.time <= 5 ? 'var(--nim-error)' : 'var(--nim-success)'} />
          {game.flowers.map(index => {
            const { x, y } = spots[index];
            return (
              <g key={index} transform={`translate(${x} ${y})`} fill="var(--nim-success)">
                {[0, 60, 120, 180, 240, 300].map(angle =>
                  <ellipse key={angle} cy="-9" rx="5" ry="7" transform={`rotate(${angle})`} />)}
                <circle r="6" fill="var(--nim-warning)" stroke="var(--nim-bg)" strokeWidth="2" />
              </g>
            );
          })}
          {bugs(game.flight).map(({ x, y }, i) => (
            <g key={i} transform={`translate(${x} ${y})`} fill="var(--nim-text)">
              <circle cy="-9" r="6" />
              <circle r="11" fill="var(--nim-error)" />
              <path d="M0 -10V10" stroke="var(--nim-text)" strokeWidth="2" />
              <circle cx="-5" cy="-2" r="2" /><circle cx="5" cy="3" r="2" />
            </g>
          ))}
          <g transform={`translate(${game.bee.x} ${game.bee.y})`}>
            {game.combo > 0 && <circle r="19" fill="none" stroke="var(--nim-warning)" strokeWidth="2"
              pathLength="1" strokeDasharray={`${game.combo / comboWindow} 1`} transform="rotate(-90)" />}
            {game.hit > 0 && <circle r="19" fill="none" stroke="var(--nim-error)" strokeDasharray="4 3" />}
            <g stroke="var(--nim-primary)" fill="var(--nim-bg)" strokeWidth="1.5">
              <ellipse cx="-8" cy="-9" rx="5" ry="8" transform="rotate(-25)" />
              <ellipse cx="8" cy="-9" rx="5" ry="8" transform="rotate(25)" />
            </g>
            <ellipse rx="12" ry="9" fill="var(--nim-warning)" stroke="var(--nim-text)" strokeWidth="2" />
            <path d="M-5 -8V8M1 -9V9" stroke="var(--nim-text)" strokeWidth="3" />
            <circle cx="7" cy="-2" r="2" fill="var(--nim-text)" />
            {(game.hit > 0.85 || game.combo > 0.7) &&
              <text y={game.bee.y < 39 ? 34 : -23} textAnchor="middle" fill="var(--nim-text)" fontWeight="bold">
                {game.hit > 0.85 ? '−2s' : `+${game.reward}`}
              </text>}
          </g>
        </svg>
        {!playing && <span className="arcade-message">
          {game.phase === 'finished' && <strong>Time’s up!</strong>}{action}
        </span>}
      </button>
      <p className="session-side-game-status" role="status">
        {Math.ceil(game.time)}s · Score {game.score} · Best {game.best}
      </p>
    </div>
  );
}
