import React, { useState } from 'react';

const highestNumber = 9;
type Direction = 'higher' | 'lower';
interface Run {
  number: number;
  streak: number;
  best: number;
  result: 'Correct' | 'Miss' | null;
}

function start(): Run {
  // Start away from either end so the first guess has two possible outcomes.
  return { number: 2 + Math.floor(Math.random() * (highestNumber - 2)), streak: 0, best: 0, result: null };
}

export function HigherLowerGame() {
  const [run, setRun] = useState(start);

  function guess(direction: Direction) {
    const next = 1 + Math.floor(Math.random() * (highestNumber - 1));
    setRun(current => {
      // Draw from every number except the current one and skip the gap.
      const number = next >= current.number ? next + 1 : next;
      const correct = direction === 'higher' ? number > current.number : number < current.number;
      const streak = correct ? current.streak + 1 : 0;
      return { number, streak, best: Math.max(streak, current.best), result: correct ? 'Correct' : 'Miss' };
    });
  }

  return (
    <div className="higher-lower-game">
      <p>Will the next number be higher or lower?</p>
      <div className="higher-lower-game-number" aria-hidden="true">{run.number}</div>
      <div className="higher-lower-game-choices">
        <button type="button" onClick={() => guess('lower')}>Lower</button>
        <button type="button" onClick={() => guess('higher')}>Higher</button>
      </div>
      <p className="session-side-game-status" role="status">
        <span className="sr-only">Number {run.number}. </span>
        {run.result && `${run.result} · `}Streak {run.streak} · Best {run.best}
      </p>
    </div>
  );
}
