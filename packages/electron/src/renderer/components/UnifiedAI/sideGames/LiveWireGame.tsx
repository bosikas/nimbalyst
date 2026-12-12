import React, { useState } from 'react';

// Each bit is one end of a wire, clockwise from north.
const directions = ['up', 'right', 'down', 'left'];

function neighbors(index: number, size: number) {
  return [
    index - size,
    index % size === size - 1 ? -1 : index + 1,
    index + size,
    index % size === 0 ? -1 : index - 1,
  ];
}

function rotate(wire: number) {
  return ((wire << 1) & 15) | (wire >> 3);
}

function powered(wires: number[], size: number) {
  const lit = new Set([0]);
  for (const index of lit) {
    neighbors(index, size).forEach((next, direction) => {
      if (next < 0 || next >= wires.length) return;
      const opposite = (direction + 2) % 4;
      if ((wires[index] & (1 << direction)) && (wires[next] & (1 << opposite))) lit.add(next);
    });
  }
  return lit;
}

function puzzle(size: number) {
  // Grow one connected tree before scrambling so every board has a solution.
  const wires = Array<number>(size * size).fill(0);
  const stack = [0];
  while (stack.length) {
    const index = stack[stack.length - 1];
    const adjacent = neighbors(index, size);
    const options = adjacent.filter(next => wires[next] === 0);
    if (!options.length) {
      stack.pop();
      continue;
    }
    const next = options[Math.floor(Math.random() * options.length)];
    const direction = adjacent.indexOf(next);
    wires[index] |= 1 << direction;
    wires[next] |= 1 << ((direction + 2) % 4);
    stack.push(next);
  }
  for (let i = 0; i < wires.length; i++) {
    const turns = Math.floor(Math.random() * 4);
    for (let turn = 0; turn < turns; turn++) wires[i] = rotate(wires[i]);
  }
  if (powered(wires, size).size === wires.length) wires[0] = rotate(wires[0]);
  return { size, wires, moves: 0 };
}

export function LiveWireGame() {
  const [board, setBoard] = useState(() => puzzle(3));
  const { size, wires, moves } = board;
  const lit = powered(wires, size);
  const solved = lit.size === wires.length;

  return (
    <div className="live-wire-game">
      <p className="arcade-help">Turn the wires to light every node from the square in the top left.</p>
      <div className="live-wire-board" style={{ gridTemplateColumns: `repeat(${size}, 1fr)` }}>
        {wires.map((wire, index) => {
          const ends = directions.filter((_, direction) => wire & (1 << direction));
          const on = lit.has(index);
          return (
            <button type="button" key={index} data-lit={on} disabled={solved || wire === 15}
              aria-label={`${index === 0 ? 'Source' : 'Wire ' + (index + 1)}, ${ends.join(' ')}, ${on ? 'lit' : 'off'}`}
              onClick={() => setBoard({ size, moves: moves + 1,
                wires: wires.map((value, i) => i === index ? rotate(value) : value) })}>
              <svg viewBox="0 0 48 48" aria-hidden="true">
                {directions.map((key, d) => (wire & (1 << d)) !== 0 &&
                  <path key={key} d="M24 24V0" transform={`rotate(${90 * d} 24 24)`} stroke="currentColor" strokeWidth="5" />)}
                {index === 0
                  ? <rect x="14" y="14" width="20" height="20" rx="4" fill="currentColor" />
                  : <circle cx="24" cy="24" r="7" stroke="currentColor" strokeWidth="3" fill="var(--nim-bg)" />}
                {on && <circle cx="24" cy="24" r="3" fill={index === 0 ? 'var(--nim-bg)' : 'currentColor'} />}
              </svg>
            </button>
          );
        })}
      </div>
      <p className="session-side-game-status" role="status">
        {solved ? 'All connected!' : `${lit.size}/${wires.length} lit`} · Moves {moves}
      </p>
      {solved && <button className="arcade-action" type="button"
        onClick={() => setBoard(puzzle(Math.min(size + 1, 5)))}>
        {size < 5 ? 'Larger grid' : 'Next grid'}
      </button>}
    </div>
  );
}
