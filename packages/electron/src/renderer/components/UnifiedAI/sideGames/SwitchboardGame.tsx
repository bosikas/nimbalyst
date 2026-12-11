import React, { useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

const columns = 4;
const rows = 3;
const positions = Array.from({ length: columns * rows }, (_, index) => ({
  row: Math.floor(index / columns),
  column: index % columns,
}));

function isHorizontal(index: number) {
  const { row, column } = positions[index];
  return (row + column) % 2 === 0;
}

function flipSwitch(lights: boolean[], index: number) {
  const selected = positions[index];
  return positions.map(({ row, column }, position) => {
    const affected = isHorizontal(index)
      ? row === selected.row && Math.abs(column - selected.column) <= 1
      : column === selected.column && Math.abs(row - selected.row) <= 1;
    return affected ? !lights[position] : lights[position];
  });
}

function makePuzzle() {
  const off = positions.map(() => false);
  // Scramble by playing legal moves from the solved board.
  let lights = off;
  for (let move = 0; move < 5; move++) {
    lights = flipSwitch(lights, Math.floor(Math.random() * lights.length));
  }
  return lights.some(Boolean) ? lights : flipSwitch(off, 0);
}

export function SwitchboardGame() {
  const [lights, setLights] = useState(makePuzzle);
  const litCount = lights.filter(Boolean).length;

  return (
    <div className="switchboard-game">
      <p>Turn off every light. Arrows flip nearby switches.</p>
      <div className="session-side-game-board">
        {lights.map((lit, index) => {
          const horizontal = isHorizontal(index);
          return (
            <button key={index} type="button" className="session-side-game-tile switchboard-game-switch"
              aria-label={`Switch ${index + 1}, ${horizontal ? 'horizontal' : 'vertical'}`}
              aria-pressed={lit} aria-disabled={litCount === 0}
              onClick={() => setLights(current => current.some(Boolean) ? flipSwitch(current, index) : current)}>
              <span aria-hidden="true">
                <MaterialSymbol icon={horizontal ? 'swap_horiz' : 'swap_vert'} size={17} />
              </span>
            </button>
          );
        })}
      </div>
      <p className="session-side-game-status" role="status">
        {litCount === 0 ? 'All lights off!' : `${litCount} ${litCount === 1 ? 'light' : 'lights'} on`}
      </p>
    </div>
  );
}
