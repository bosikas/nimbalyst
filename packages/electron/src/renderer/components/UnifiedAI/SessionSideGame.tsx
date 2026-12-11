import React, { useId, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import './sessionSideGame.css';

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

export function SessionSideGame() {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [round, setRound] = useState<Round | null>(null);

  function toggle() {
    if (!round) setRound(deal());
    setOpen(!open);
  }

  return (
    <aside className="session-side-game" aria-label="Side game">
      <div className="session-side-game-content">
        <button type="button" className="session-side-game-toggle" onClick={toggle}
          aria-expanded={open} aria-controls={panelId}>
          <span aria-hidden="true"><MaterialSymbol icon="sports_esports" size={16} /></span>
          {open ? 'Hide game' : 'Play'}
        </button>
        <section id={panelId} className="session-side-game-panel" aria-label="Pair Up" hidden={!open}>
          {round && <>
            <header className="session-side-game-header">
              <h2>Pair Up</h2>
              <button type="button" className="session-side-game-reset" aria-label="New round"
                onClick={() => setRound(deal())}>
                <MaterialSymbol icon="refresh" size={16} />
              </button>
            </header>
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
                    onClick={() => setRound(current => current && revealTile(current, index))}>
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
          </>}
        </section>
      </div>
    </aside>
  );
}
