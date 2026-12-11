import React, { useId, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { CometHopGame } from './sideGames/CometHopGame';
import { HigherLowerGame } from './sideGames/HigherLowerGame';
import { PairUpGame } from './sideGames/PairUpGame';
import { SwitchboardGame } from './sideGames/SwitchboardGame';
import './sessionSideGame.css';

const games = {
  pairUp: { label: 'Pair Up', Component: PairUpGame },
  switchboard: { label: 'Switchboard', Component: SwitchboardGame },
  higherLower: { label: 'Higher or Lower', Component: HigherLowerGame },
  cometHop: { label: 'Comet Hop', Component: CometHopGame },
};
type GameId = keyof typeof games;
const gameIds = Object.keys(games) as GameId[];

export function SessionSideGame() {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<GameId | null>(null);
  const [rounds, setRounds] = useState({ pairUp: 0, switchboard: 0, higherLower: 0, cometHop: 0 });

  return (
    <aside className="session-side-game" aria-label="Side game">
      <div className="session-side-game-content">
        <button type="button" className="session-side-game-toggle"
          onClick={() => {
            setSelected(current => current ?? 'pairUp');
            setOpen(current => !current);
          }}
          aria-expanded={open} aria-controls={panelId}>
          <span aria-hidden="true"><MaterialSymbol icon="sports_esports" size={16} /></span>
          {open ? 'Hide game' : 'Play'}
        </button>
        <div id={panelId} className="session-side-game-panel" hidden={!open}>
          {selected && <>
            <header className="session-side-game-header">
              <select aria-label="Choose a game" value={selected}
                onChange={event => setSelected(event.target.value as GameId)}>
                {gameIds.map(id => <option key={id} value={id}>{games[id].label}</option>)}
              </select>
              <button type="button" className="session-side-game-reset" aria-label="New round"
                onClick={() => setRounds(current => ({ ...current, [selected]: current[selected] + 1 }))}>
                <MaterialSymbol icon="refresh" size={16} />
              </button>
            </header>
            {gameIds.map(id => {
              const { label, Component } = games[id];
              return (
                <section key={id} aria-label={label} hidden={id !== selected}>
                  <Component key={rounds[id]} active={open && id === selected} />
                </section>
              );
            })}
          </>}
        </div>
      </div>
    </aside>
  );
}
