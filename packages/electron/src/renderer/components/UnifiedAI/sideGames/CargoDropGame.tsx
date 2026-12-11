import React, { useRef, useState } from 'react';
import { arenaHeight, arenaWidth, boardPoint, useArcadeFrames, type ArcadePhase } from './arcade';

interface Crate {
  id: number;
  x: number;
  y: number;
  width: number;
  tilt: number;
}

interface Load extends Crate { vx: number; vy: number }

interface Yard {
  phase: ArcadePhase;
  time: number;
  stack: Crate[];
  load: Load | null;
  drops: number;
  score: number;
  best: number;
  feedback: string;
}

const crateHeight = 23;
const railY = 17;
const platform: Crate = { id: 0, x: 160, y: 223, width: 122, tilt: 0 };
const swingDistance = 111;

function newYard(best = 0): Yard {
  return { phase: 'ready', time: 0, stack: [platform], load: null, drops: 0, score: 0, best, feedback: '' };
}

function suspended(yard: Yard): Load {
  const speed = 1.65 + Math.min(yard.drops * 0.1, 1.25);
  const angle = yard.time * speed;

  return {
    id: yard.drops + 1,
    x: 160 + Math.sin(angle) * swingDistance,
    y: 64 - Math.sin(angle) ** 2 * 17,
    width: [63, 54, 60, 47, 56, 42][yard.drops % 6],
    tilt: -Math.sin(angle) * 10,
    vx: Math.cos(angle) * swingDistance * speed * 0.42,
    vy: 0,
  };
}

function advanceYard(yard: Yard, seconds: number): Yard {
  if (yard.phase !== 'playing') return yard;
  const time = yard.time + seconds;
  if (!yard.load) return { ...yard, time };

  const falling = yard.load;
  const vy = falling.vy + 570 * seconds;
  const load = { ...falling, x: falling.x + falling.vx * seconds, y: falling.y + vy * seconds, vy };
  const top = yard.stack[yard.stack.length - 1];
  const landingY = top.y - (top.id === 0 ? 8 : crateHeight) / 2 - crateHeight / 2;
  const distance = Math.abs(load.x - top.x);
  const overlap = Math.min(load.width, top.width, (load.width + top.width) / 2 - distance);

  if (falling.y <= landingY && load.y >= landingY) {
    if (overlap >= Math.min(load.width, top.width) * 0.47) {
      const centered = distance < 8;
      const score = yard.score + (centered ? 2 : 1);
      const drops = yard.drops + 1;
      const crate = { ...load, y: landingY, tilt: centered ? 0 : (load.x > top.x ? 5 : -5) };
      const offset = Math.max(0, 123 - landingY);
      const stack = [...yard.stack, crate]
        .map(block => ({ ...block, y: block.y + offset }))
        .filter(block => block.y <= arenaHeight + crateHeight);
      return {
        ...yard, time, drops, stack, score, best: Math.max(score, yard.best), load: null,
        feedback: centered ? 'Perfect +2' : 'Delivered +1',
      };
    }
    if (overlap > 0) {
      return {
        ...yard, time, load: { ...load, vx: (load.x > top.x ? 1 : -1) * 100, tilt: load.x > top.x ? 30 : -30 },
      };
    }
  }

  if (load.y > arenaHeight + crateHeight) {
    return { ...yard, time, load, phase: 'finished', feedback: 'Cargo lost' };
  }

  return { ...yard, time, load };
}

function CrateView({ crate }: { crate: Crate }) {
  return <span className={crate.id === 0 ? 'cargo-drop-platform' : 'cargo-drop-crate'}
    data-paint={crate.id % 3}
    style={{ ...boardPoint(crate.x, crate.y), width: `${crate.width / arenaWidth * 100}%`, rotate: `${crate.tilt}deg` }} />;
}

export function CargoDropGame({ active }: { active: boolean }) {
  const [yard, setYard] = useState(newYard);
  const arena = useRef<HTMLButtonElement>(null);

  useArcadeFrames(arena, yard.phase === 'playing', active,
    seconds => setYard(current => advanceYard(current, seconds)),
    () => setYard(current => current.phase === 'playing' ? { ...current, phase: 'paused' } : current));

  function act() {
    setYard(current => {
      if (current.phase === 'finished') return { ...newYard(current.best), phase: 'playing' };
      if (current.phase !== 'playing') return { ...current, phase: 'playing' };
      if (current.load) return current;
      return { ...current, load: suspended(current), feedback: '' };
    });
  }

  const cargo = yard.load ?? suspended(yard);
  const action = {
    ready: 'Start shift', paused: 'Resume shift', finished: 'Try again',
    playing: yard.load ? 'Cargo falling' : 'Drop cargo',
  }[yard.phase];

  return (
    <div className="cargo-drop-game">
      <p className="arcade-help">Click or press Space to let go. Land in the middle for double points.</p>
      <button ref={arena} type="button" className="arcade-arena cargo-drop-arena" aria-label={action}
        onClick={act} onKeyDown={event => {
          if (event.repeat && (event.key === ' ' || event.key === 'Enter')) event.preventDefault();
        }}>
        <span className="cargo-drop-rail" style={{ top: `${railY / arenaHeight * 100}%` }} />
        {!yard.load && <span className="cargo-drop-cable"
          style={{ ...boardPoint(cargo.x, railY), height: `${(cargo.y - crateHeight / 2 - railY) / arenaHeight * 100}%` }} />}
        {yard.stack.map(crate => <CrateView key={crate.id} crate={crate} />)}
        <CrateView crate={cargo} />
        {yard.feedback && yard.phase === 'playing' && <span className="arcade-toast">{yard.feedback}</span>}
        {yard.phase !== 'playing' && (
          <span className="arcade-message">
            {yard.phase === 'finished' && <strong>{yard.feedback}</strong>}
            {action}
          </span>
        )}
      </button>
      <p className="session-side-game-status" role="status">
        Cargo {yard.drops} · Score {yard.score} · Best {yard.best}
      </p>
    </div>
  );
}
