import React, { useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

const symbols = [
  { icon: 'diamond', label: 'Diamond' },
  { icon: 'star', label: 'Star' },
  { icon: 'dark_mode', label: 'Moon' },
  { icon: 'change_history', label: 'Triangle' },
  { icon: 'favorite', label: 'Heart' },
  { icon: 'bolt', label: 'Lightning' },
];

interface Round {
  tiles: typeof symbols;
  revealed: number[];
  matched: number[];
}

function deal(): Round {
  const tiles = symbols.flatMap(symbol => [symbol, symbol]);
  for (let index = tiles.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [tiles[index], tiles[swap]] = [tiles[swap], tiles[index]];
  }
  return { tiles, revealed: [], matched: [] };
}

function revealTile(round: Round, index: number): Round {
  if (round.matched.includes(index) || round.revealed.includes(index)) return round;

  const [first] = round.revealed;
  if (round.revealed.length !== 1) return { ...round, revealed: [index] };
  if (round.tiles[first] === round.tiles[index]) {
    return { ...round, revealed: [], matched: [...round.matched, first, index] };
  }
  return { ...round, revealed: [first, index] };
}

export function PairUpGame() {
  const [round, setRound] = useState(deal);

  return (
    <div className="pair-up-game">
      <p>Flip two tiles to find a pair.</p>
      <div className="session-side-game-board">
        {round.tiles.map((symbol, index) => {
          const matched = round.matched.includes(index);
          const showing = matched || round.revealed.includes(index);
          const tileLabel = `Tile ${index + 1}`;
          return (
            <button key={index} type="button" className="session-side-game-tile"
              aria-label={showing ? `${tileLabel}, ${symbol.label}${matched ? ', matched' : ''}` : tileLabel}
              aria-disabled={showing} data-showing={showing} data-matched={matched}
              onClick={() => setRound(current => revealTile(current, index))}>
              {showing ? <MaterialSymbol icon={symbol.icon} size={19} fill /> : <span aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      <p className="session-side-game-status" role="status">
        {round.matched.length === round.tiles.length
          ? 'All pairs found!'
          : `${round.matched.length / 2} of ${symbols.length} pairs${round.revealed.length === 2 ? ' · No match' : ''}`}
      </p>
    </div>
  );
}
