import React, { useId, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { CometHopGame } from './sideGames/CometHopGame';
import { NeedleDiveGame } from './sideGames/NeedleDiveGame';
import { RippleShotGame } from './sideGames/RippleShotGame';
import { CargoDropGame } from './sideGames/CargoDropGame';
import './sessionSideGame.css';

const games = {
  cometHop: { label: 'Comet Hop', Component: CometHopGame },
  needleDive: { label: 'Needle Dive', Component: NeedleDiveGame },
  rippleShot: { label: 'Ripple Shot', Component: RippleShotGame },
  cargoDrop: { label: 'Cargo Drop', Component: CargoDropGame },
};
type GameId = keyof typeof games;
const gameIds = Object.keys(games) as GameId[];

export function SessionSideGame() {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<GameId | null>(null);
  const [rounds, setRounds] = useState({ cometHop: 0, needleDive: 0, rippleShot: 0, cargoDrop: 0 });

  return (
    <aside className="session-side-game" aria-label="Side game">
      <div className="session-side-game-content">
        <button type="button" className="session-side-game-toggle"
          onClick={() => {
            setSelected(current => current ?? 'cometHop');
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
