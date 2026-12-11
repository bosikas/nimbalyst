import React, { useRef, useState } from 'react';
import { arenaWidth, arenaHeight, boardPoint, clamp, useArcadeFrames, type ArcadePhase } from './arcade';

interface Point { x: number; y: number }
interface Marble extends Point { vx: number; vy: number; age: number }
interface Ripple {
  phase: ArcadePhase;
  stage: number;
  shots: number;
  lit: number[];
  score: number;
  best: number;
  chain: number;
  ball: Marble | null;
}

const launch = { x: 160, y: 216 };
const targets: Point[] = [
  { x: 160, y: 162 }, { x: 91, y: 144 }, { x: 229, y: 144 },
  { x: 160, y: 87 }, { x: 61, y: 58 }, { x: 259, y: 58 }, { x: 160, y: 27 },
];
const bumpers: Point[] = [{ x: 105, y: 99 }, { x: 215, y: 99 }, { x: 160, y: 121 }];
const shotCount = 4;
const ballRadius = 5;

function newBoard(best = 0): Ripple {
  return { phase: 'ready', stage: 1, shots: shotCount, lit: [], score: 0, best, chain: 0, ball: null };
}

function stagePoint(point: Point, stage: number): Point {
  if (stage === 1) return point;
  const offset = Math.sin(stage * 1.8 + point.y) * Math.min(stage * 3, 25);
  return { x: point.x + offset, y: point.y };
}

function bumperPoint(point: Point, stage: number, age = 0): Point {
  const base = stagePoint(point, stage);
  return { ...base, x: base.x + Math.sin(age * 3 + point.x) * 7 };
}

function finishShot(board: Ripple): Ripple {
  if (board.lit.length === targets.length) {
    return { ...board, phase: 'ready', stage: board.stage + 1, shots: shotCount, lit: [], ball: null };
  }
  return { ...board, phase: board.shots === 0 ? 'finished' : 'ready', ball: null };
}

function advanceShot(board: Ripple, seconds: number): Ripple {
  if (board.phase !== 'playing' || !board.ball) return board;
  const ball = { ...board.ball };
  const lit = [...board.lit];
  let score = board.score;
  let chain = board.chain;
  // Small physics steps keep a fast marble from passing through a bumper.
  const steps = Math.ceil(seconds * 180);
  const step = seconds / steps;
  for (let index = 0; index < steps; index++) {
    ball.x += ball.vx * step;
    ball.y += ball.vy * step;
    ball.age += step;
    ball.vy += 116 * step;

    if (ball.x < ballRadius || ball.x > arenaWidth - ballRadius) {
      ball.x = clamp(ball.x, ballRadius, arenaWidth - ballRadius);
      ball.vx *= -1;
    }
    if (ball.y < ballRadius) {
      ball.y = ballRadius;
      ball.vy = Math.abs(ball.vy);
    }

    for (const point of bumpers) {
      const bumper = bumperPoint(point, board.stage, ball.age);
      const dx = ball.x - bumper.x;
      const dy = ball.y - bumper.y;
      const distance = Math.hypot(dx, dy);
      const normalX = distance > 0 ? dx / distance : 0;
      const normalY = distance > 0 ? dy / distance : 1;
      const approach = ball.vx * normalX + ball.vy * normalY;
      if (distance < 19 && approach < 0) {
        ball.x = bumper.x + normalX * 19;
        ball.y = bumper.y + normalY * 19;
        ball.vx -= 2.04 * approach * normalX;
        ball.vy -= 2.04 * approach * normalY;
      }
    }

    targets.forEach((point, id) => {
      const target = stagePoint(point, board.stage);
      if (!lit.includes(id) && Math.hypot(target.x - ball.x, target.y - ball.y) <= 16) {
        lit.push(id);
        score += ++chain;
      }
    });

    if (ball.y > arenaHeight + ballRadius || ball.age >= 4.5) {
      return finishShot({ ...board, lit, score, chain, best: Math.max(score, board.best) });
    }
  }

  return { ...board, ball, lit, score, chain, best: Math.max(score, board.best) };
}

function vectorAngle(x: number, y: number) {
  return clamp(Math.atan2(x, Math.max(12, -y)), -1.32, 1.32);
}

export function RippleShotGame({ active }: { active: boolean }) {
  const [board, setBoard] = useState(newBoard);
  const [aim, setAim] = useState(0);
  const dragStart = useRef<Point | null>(null);
  const arena = useRef<HTMLButtonElement>(null);

  useArcadeFrames(arena, board.phase === 'playing', active,
    seconds => setBoard(current => advanceShot(current, seconds)),
    () => setBoard(current => current.phase === 'playing' ? { ...current, phase: 'paused' } : current));

  function fire(angle: number) {
    setBoard(current => {
      if (current.phase === 'paused') return { ...current, phase: 'playing' };
      if (current.phase === 'finished') return newBoard(current.best);
      if (current.ball) return current;

      return {
        ...current, shots: current.shots - 1, phase: 'playing', chain: 0,
        ball: { ...launch, vx: Math.sin(angle) * 295, vy: -Math.cos(angle) * 295, age: 0 },
      };
    });
  }

  function pointerPoint(event: React.PointerEvent<HTMLButtonElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width * arenaWidth,
      y: (event.clientY - rect.top) / rect.height * arenaHeight,
    };
  }

  function aimAt(point: Point) {
    const start = dragStart.current;
    if (start && Math.hypot(point.x - start.x, point.y - start.y) > 7) {
      return vectorAngle(start.x - point.x, start.y - point.y);
    }
    return vectorAngle(point.x - launch.x, point.y - launch.y);
  }

  const action = { ready: 'Fire marble', playing: 'Marble in motion', paused: 'Resume shot', finished: 'Try again' }[board.phase];

  return (
    <div className="ripple-shot-game">
      <p className="arcade-help">Click to shoot or pull back and release. Use ← → and Space to play by keyboard.</p>
      <button ref={arena} type="button" className="arcade-arena ripple-shot-arena" aria-label={action}
        onPointerDown={event => {
          if (event.button !== 0 || board.phase !== 'ready') return;
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          dragStart.current = pointerPoint(event);
          setAim(aimAt(dragStart.current));
        }}
        onPointerMove={event => {
          if (board.phase === 'ready') setAim(aimAt(pointerPoint(event)));
        }}
        onPointerUp={event => {
          if (!dragStart.current) return;
          const angle = aimAt(pointerPoint(event));
          dragStart.current = null;
          setAim(angle);
          fire(angle);
        }}
        onLostPointerCapture={() => { dragStart.current = null; }}
        onPointerCancel={() => { dragStart.current = null; }}
        onClick={event => {
          if (board.phase === 'paused' || board.phase === 'finished' || event.detail === 0) fire(aim);
        }}
        onKeyDown={event => {
          if (board.phase !== 'ready' || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
          event.preventDefault();
          setAim(current => clamp(current + (event.key === 'ArrowLeft' ? -0.07 : 0.07), -1.32, 1.32));
        }}>
        {targets.map((point, id) => {
          const target = stagePoint(point, board.stage);
          return <span key={id} className="ripple-shot-target" style={boardPoint(target.x, target.y)}
            data-lit={board.lit.includes(id)} />;
        })}
        {bumpers.map((point, id) => {
          const bumper = bumperPoint(point, board.stage, board.ball?.age);
          return <span key={id} className="ripple-shot-bumper" style={boardPoint(bumper.x, bumper.y)} />;
        })}
        {board.phase === 'ready' && [12, 21, 30].map(distance => (
          <span key={distance} className="ripple-shot-guide"
            style={boardPoint(launch.x + Math.sin(aim) * distance, launch.y - Math.cos(aim) * distance)} />
        ))}
        <span className="ripple-shot-ball" style={boardPoint(board.ball?.x ?? launch.x, board.ball?.y ?? launch.y)} />
        {board.chain > 1 && <span className="arcade-toast">{board.chain}× chain</span>}
        {(board.phase === 'paused' || board.phase === 'finished') && (
          <span className="arcade-message">
            {board.phase === 'finished' && <strong>Out of marbles</strong>}
            {action}
          </span>
        )}
      </button>
      <p className="session-side-game-status" role="status">
        Board {board.stage} · {board.shots} left · Score {board.score} · Best {board.best}
      </p>
    </div>
  );
}
