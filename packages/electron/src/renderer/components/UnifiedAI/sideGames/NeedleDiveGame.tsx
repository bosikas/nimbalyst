import React, { useRef, useState } from 'react';
import { arenaWidth, boardPoint, clamp, useArcadeFrames, type ArcadePhase } from './arcade';

interface Gate {
  id: number;
  center: number;
  width: number;
  y: number;
}

interface Dive {
  phase: ArcadePhase;
  x: number;
  steeringRight: boolean;
  gates: Gate[];
  cleared: number;
  pending: number;
  score: number;
  best: number;
  feedback: string;
}

const shipY = 162;
const shipRadius = 6;
const gateSpacing = 82;
const gateRoute = [156, 207, 240, 178, 107, 68, 120, 198, 248, 194, 126, 91];

function makeGate(id: number, y: number): Gate {
  return { id, y, center: gateRoute[id % gateRoute.length], width: Math.max(55, 114 - id * 1.35) };
}

function newDive(best = 0): Dive {
  return {
    phase: 'ready', x: 160, steeringRight: false,
    gates: [makeGate(0, 45), makeGate(1, -37), makeGate(2, -119)],
    cleared: 0, pending: 0, score: 0, best, feedback: '',
  };
}

function advanceDive(dive: Dive, seconds: number, held: boolean): Dive {
  if (dive.phase !== 'playing') return dive;
  const speed = 83 + Math.min(dive.cleared * 3, 92);
  const x = clamp(dive.x + (held ? 99 : -87) * seconds, shipRadius, arenaWidth - shipRadius);
  const gates = dive.gates.map(gate => ({ ...gate, y: gate.y + speed * seconds }));
  const gate = gates[0];
  const distance = gate.width / 2 - Math.abs(x - gate.center) - shipRadius;
  if (gate.y >= shipY - 11 && gate.y <= shipY + 11 && distance < 0) {
    return { ...dive, phase: 'finished', x, gates, feedback: 'Clipped the canyon' };
  }
  if (gate.y <= shipY + 11) return { ...dive, x, gates, steeringRight: held };

  const cleared = dive.cleared + 1;
  const close = distance < 14;
  const pending = dive.pending + (close ? 3 : 1);
  const checkpoint = cleared % 3 === 0;
  const score = dive.score + (checkpoint ? pending : 0);
  const last = gates[gates.length - 1];
  const spacing = gateSpacing + Math.min(cleared * 1.8, 63);

  return {
    ...dive, x, cleared, score, steeringRight: held,
    best: Math.max(score, dive.best), pending: checkpoint ? 0 : pending,
    feedback: checkpoint ? `Banked +${pending}` : close ? 'Near miss +3' : '',
    gates: [...gates.slice(1), makeGate(last.id + 1, last.y - spacing)],
  };
}

export function NeedleDiveGame({ active }: { active: boolean }) {
  const [dive, setDive] = useState(newDive);
  const held = useRef(false);
  const arena = useRef<HTMLButtonElement>(null);

  useArcadeFrames(arena, dive.phase === 'playing', active,
    seconds => {
      const steeringRight = held.current;
      setDive(current => advanceDive(current, seconds, steeringRight));
    },
    () => {
      held.current = false;
      setDive(current => current.phase === 'playing' ? { ...current, phase: 'paused' } : current);
    });

  function press() {
    held.current = true;
    setDive(current => {
      if (current.phase === 'playing') return current;
      if (current.phase === 'paused') return { ...current, phase: 'playing' };
      return { ...newDive(current.best), phase: 'playing' };
    });
  }

  function release() {
    held.current = false;
  }

  const action = { ready: 'Start dive', playing: 'Steer right', paused: 'Resume dive', finished: 'Try again' }[dive.phase];

  return (
    <div className="needle-dive-game">
      <p className="arcade-help">Hold Space or press the field to steer right. Release to drift left.</p>
      <button ref={arena} type="button" className="arcade-arena needle-dive-arena" aria-label={action}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          press();
        }}
        onLostPointerCapture={release} onPointerUp={release} onPointerCancel={release} onBlur={release}
        onKeyDown={event => {
          if (event.key !== ' ' && event.key !== 'Enter') return;
          event.preventDefault();
          if (!event.repeat) press();
        }}
        onKeyUp={event => {
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            release();
          }
        }}
        onClick={event => {
          if (event.detail === 0 && dive.phase !== 'playing') {
            press();
            release();
          }
        }}>
        {dive.gates.map(gate => (
          <span key={gate.id} className="needle-dive-gate" data-checkpoint={(gate.id + 1) % 3 === 0}
            style={{ ...boardPoint(gate.center, gate.y), width: `${gate.width / arenaWidth * 100}%` }} />
        ))}
        <span className="needle-dive-ship" data-right={dive.steeringRight} style={boardPoint(dive.x, shipY)} />
        {dive.feedback && dive.phase === 'playing' && <span className="arcade-toast">{dive.feedback}</span>}
        {dive.phase !== 'playing' && (
          <span className="arcade-message">
            {dive.phase === 'finished' && <strong>{dive.feedback}</strong>}
            {action}
          </span>
        )}
      </button>
      <p className="session-side-game-status" role="status">
        Banked {dive.score} · Unbanked {dive.pending} · Best {dive.best}
      </p>
      <p className="arcade-help">Skim the edges for bonus points. Every third gate banks your score.</p>
    </div>
  );
}
