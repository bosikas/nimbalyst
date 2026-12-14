import React, { useId, useState } from 'react';
import { useAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { CometHopGame } from './sideGames/CometHopGame';
import { NeedleDiveGame } from './sideGames/NeedleDiveGame';
import { RippleShotGame } from './sideGames/RippleShotGame';
import { CargoDropGame } from './sideGames/CargoDropGame';
import { LiveWireGame } from './sideGames/LiveWireGame';
import { EchoOrbitGame } from './sideGames/EchoOrbitGame';
import { DiceHeistGame } from './sideGames/DiceHeistGame';
import { PollenDashGame } from './sideGames/PollenDashGame';
import { DeepDrillGame } from './sideGames/DeepDrillGame';
import { SpireSiegeGame } from './sideGames/SpireSiegeGame';
import { LittleAutomatonGame } from './sideGames/LittleAutomatonGame';
import { sideGameOpenAtom, sideGameSelectedAtom } from '../../store/atoms/sideGames';
import './sessionSideGame.css';

const games = {
  cometHop: { label: 'Comet Hop', Component: CometHopGame },
  needleDive: { label: 'Needle Dive', Component: NeedleDiveGame },
  rippleShot: { label: 'Ripple Shot', Component: RippleShotGame },
  cargoDrop: { label: 'Cargo Drop', Component: CargoDropGame },
  pollenDash: { label: 'Pollen Dash', Component: PollenDashGame },
  liveWire: { label: 'Live Wire', Component: LiveWireGame },
  echoOrbit: { label: 'Echo Orbit', Component: EchoOrbitGame },
  diceHeist: { label: 'Dice Heist', Component: DiceHeistGame },
  deepDrill: { label: 'Deep Drill', Component: DeepDrillGame },
  spireSiege: { label: 'Spire Siege', Component: SpireSiegeGame },
  littleAutomaton: { label: 'Little Automaton', Component: LittleAutomatonGame },
};
type GameId = keyof typeof games;
const gameIds = Object.keys(games) as GameId[];

export function SessionSideGame() {
  const panelId = useId();
  // Open state and the chosen game live in atoms so they survive switching sessions.
  const [open, setOpen] = useAtom(sideGameOpenAtom);
  const [chosen, setSelected] = useAtom(sideGameSelectedAtom);
  const selected = chosen && chosen in games ? chosen as GameId : null;
  const [rounds, setRounds] = useState<Partial<Record<GameId, number>>>(() => ({ [selected ?? 'cometHop']: 0 }));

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
                onChange={event => {
                  const id = event.target.value as GameId;
                  setRounds(current => current[id] === undefined ? { ...current, [id]: 0 } : current);
                  setSelected(id);
                }}>
                {gameIds.map(id => <option key={id} value={id}>{games[id].label}</option>)}
              </select>
              <button type="button" className="session-side-game-reset" aria-label="New round"
                onClick={() => setRounds(current => ({ ...current, [selected]: (current[selected] ?? 0) + 1 }))}>
                <MaterialSymbol icon="refresh" size={16} />
              </button>
            </header>
            {gameIds.map(id => {
              if (rounds[id] === undefined) return null;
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
