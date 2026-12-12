import React, { useRef, useState } from 'react';
import { useArcadeFrames } from './arcade';

const planets = [1, 2, 3, 4, 5];
const pulse = () => 1 + Math.floor(Math.random() * planets.length);

export function EchoOrbitGame({ active }: { active: boolean }) {
  const arena = useRef<HTMLDivElement>(null);
  const [sequence, setSequence] = useState<number[]>([]);
  const [phase, setPhase] = useState<'ready' | 'watch' | 'paused' | 'repeat' | 'miss'>('ready');
  const elapsed = useRef(0);
  const [flashing, setFlashing] = useState<number>();
  const [entered, setEntered] = useState<number[]>([]);
  const [replay, setReplay] = useState(true);
  const [best, setBest] = useState(0);
  const beat = Math.max(0.44, 0.94 - sequence.length * 0.04);

  useArcadeFrames(arena, phase === 'watch', active, seconds => {
    elapsed.current += seconds;
    const time = elapsed.current - 0.35;
    setFlashing(time >= 0 && time % beat < beat * 0.7 ? sequence[Math.floor(time / beat)] : undefined);
    if (time >= sequence.length * beat) setPhase('repeat');
  }, () => {
    setFlashing(undefined);
    setPhase('paused');
  });

  function play(pattern: number[]) {
    setSequence(pattern);
    setEntered([]);
    elapsed.current = 0;
    setPhase('watch');
    arena.current?.querySelector('button')?.focus();
  }

  function enter(number: number) {
    if (phase !== 'repeat') return;
    if (sequence[entered.length] !== number) {
      setPhase('miss');
    } else if (entered.length + 1 === sequence.length) {
      setBest(Math.max(best, sequence.length));
      play([...sequence, pulse()]);
    } else {
      setEntered([...entered, number]);
    }
  }

  const prompt = {
    ready: 'Ready?', watch: 'Watch', paused: 'Paused',
    repeat: `${entered.length} / ${sequence.length}`, miss: `Next was ${sequence[entered.length]}`,
  }[phase];

  return (
    <div className="echo-orbit-game">
      <p className="arcade-help">Repeat the flashes by clicking or pressing 1–5. Each wave adds a beat. One replay per run.</p>
      <div className="echo-orbit-board" ref={arena} onKeyDown={event => {
        if (!event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey && /^[1-5]$/.test(event.key)) {
          event.stopPropagation();
          enter(Number(event.key));
        }
      }}>
        <span className="echo-orbit-prompt" aria-live="polite">
          {flashing ?? prompt}
        </span>
        {planets.map(number => {
          const angle = 2 * Math.PI * (number - 1) / planets.length;
          return (
            <button type="button" key={number} aria-label={`Planet ${number}`}
              aria-disabled={phase !== 'repeat'} data-flash={number === flashing}
              style={{ left: `${50 + 36 * Math.sin(angle)}%`, top: `${50 - 36 * Math.cos(angle)}%` }}
              onClick={() => enter(number)}>{number}</button>
          );
        })}
      </div>
      <p className="session-side-game-status" role="status">
        {phase === 'repeat' ? 'Your turn' : prompt} · Best {best}
        {phase === 'watch' && ` · ${sequence.length} beats`}
        {phase === 'miss' && <span className="echo-orbit-answer">Pattern {sequence.join(' ')}</span>}
      </p>
      {(phase === 'ready' || phase === 'miss') &&
        <button type="button" className="arcade-action" onClick={() => {
          setReplay(true);
          play([pulse(), pulse(), pulse()]);
        }}>{phase === 'ready' ? 'Start pattern' : 'Try again'}</button>}
      {phase === 'paused' &&
        <button type="button" className="arcade-action" onClick={() => play(sequence)}>Resume pattern</button>}
      {phase === 'repeat' && replay &&
        <button type="button" className="arcade-action" onClick={() => {
          setReplay(false);
          play(sequence);
        }}>Replay pattern</button>}
    </div>
  );
}
