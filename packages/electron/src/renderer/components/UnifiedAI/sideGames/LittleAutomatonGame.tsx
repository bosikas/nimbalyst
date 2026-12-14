import React, { useMemo, useState } from 'react';
import { useIdleGame } from './useIdleGame';
import { formatAmount, formatDuration } from './deepDrill';
import {
  addInstruction, advance, buyUpgrade, clearProgram, crops, gridSize, instructionHelp, instructions,
  littleAutomatonSettingsKey, loadAutomaton, programRate, programSlots, removeInstruction, stepsPerSecond,
  unlockInstruction, upgrades, type InstructionId, type UpgradeId,
} from './littleAutomaton';

type Tab = 'program' | 'shop';
const instructionIds = Object.keys(instructions) as InstructionId[];

export function LittleAutomatonGame({ active }: { active: boolean }) {
  const { state, away, dismissAway, update } = useIdleGame(active, {
    key: littleAutomatonSettingsKey, load: loadAutomaton, advance,
  });
  const [tab, setTab] = useState<Tab>('program');
  const programKey = state ? `${state.program.join()}|${state.levels.speed}|${state.levels.land}` : '';
  // The estimate replays ten minutes of the program, so only redo it when the program or robot changes.
  const rate = useMemo(() => state ? programRate(state) : 0, [programKey]);

  if (!state) return <p className="session-side-game-status" role="status">Booting the robot…</p>;

  const size = gridSize(state);
  const slots = programSlots(state);
  const full = state.program.length >= slots;
  const locked = instructionIds.filter(id => !state.unlocked.includes(id));

  return (
    <div className="little-automaton-game">
      <p className="arcade-help">
        Build a program from the tiles below. The robot runs it in a loop: plant, wait for crops to ripen, harvest and sell. Better programs earn more, even while you are away.
      </p>
      {away && (
        <div className="idle-game-away" role="note">
          <span>While you were away ({formatDuration(away.seconds)}): +{formatAmount(away.coins)} coins</span>
          <button type="button" aria-label="Dismiss" onClick={dismissAway}>×</button>
        </div>
      )}
      <div className="little-automaton-garden" style={{ gridTemplateColumns: `repeat(${size}, 1fr)` }}
        role="img" aria-label={`Garden, ${state.cells.filter(cell => cell.crop).length} of ${state.cells.length} cells planted`}>
        {state.cells.map((cell, i) => (
          <span key={i} data-robot={i === state.robot} data-crop={cell.crop ?? undefined} data-ripe={!!cell.crop && cell.grow === 0}>
            {cell.crop && <i style={{ scale: `${0.35 + 0.65 * (1 - cell.grow / crops[cell.crop].grow)}` }} />}
          </span>
        ))}
      </div>
      <p className="session-side-game-status" role="status">
        {formatAmount(state.coins)} coins · earns ~{formatAmount(rate * 60)}/min
      </p>
      <div className="idle-game-tabs" role="group" aria-label="Little Automaton sections">
        <button type="button" aria-pressed={tab === 'program'} onClick={() => setTab('program')}>Program</button>
        <button type="button" aria-pressed={tab === 'shop'} onClick={() => setTab('shop')}>Shop</button>
      </div>

      {tab === 'program' && <>
        <div className="little-automaton-heading">
          <span>Program {state.program.length}/{slots} · {formatAmount(stepsPerSecond(state))} steps/s</span>
          <button type="button" disabled={!state.program.length} onClick={() => update(clearProgram, true)}>Clear</button>
        </div>
        <ol className="little-automaton-program">
          {state.program.length === 0 && <li className="little-automaton-empty">Empty. Add tiles below, for example Plant radish then Harvest.</li>}
          {state.program.map((id, i) => (
            <li key={i}>
              <button type="button" data-current={i === state.pc} title="Remove"
                aria-label={`Remove step ${i + 1}, ${instructions[id].label}`}
                onClick={() => update(s => removeInstruction(s, i), true)}>
                <small>{i + 1}</small>{instructions[id].label}
              </button>
            </li>
          ))}
        </ol>
        <div className="little-automaton-palette" role="group" aria-label="Instruction tiles">
          {instructionIds.filter(id => state.unlocked.includes(id)).map(id => (
            <button key={id} type="button" disabled={full} title={instructionHelp[id]}
              aria-label={`Add ${instructions[id].label}`} onClick={() => update(s => addInstruction(s, id), true)}>
              {instructions[id].label}
            </button>
          ))}
        </div>
      </>}

      {tab === 'shop' && (
        <ul className="idle-game-list">
          {(Object.keys(upgrades) as UpgradeId[]).map(id => {
            const level = state.levels[id];
            const maxed = level >= upgrades[id].max;
            const cost = upgrades[id].cost(level);
            return (
              <li key={id}>
                <button type="button" disabled={maxed || state.coins < cost} onClick={() => update(s => buyUpgrade(s, id), true)}
                  aria-label={maxed ? `${upgrades[id].name}, maxed` : `Buy ${upgrades[id].name} for ${formatAmount(cost)} coins`}>
                  <span><strong>{upgrades[id].name}</strong> {level}/{upgrades[id].max}</span>
                  <span>{maxed ? 'Max' : `${formatAmount(cost)} coins`}</span>
                  <small>{upgradeDetail(id, level)}</small>
                </button>
              </li>
            );
          })}
          {locked.map(id => (
            <li key={id}>
              <button type="button" disabled={state.coins < instructions[id].price} onClick={() => update(s => unlockInstruction(s, id), true)}
                aria-label={`Unlock ${instructions[id].label} for ${instructions[id].price} coins`}>
                <span><strong>{instructions[id].label}</strong> tile</span>
                <span>{instructions[id].price} coins</span>
                <small>{instructionHelp[id]}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function upgradeDetail(id: UpgradeId, level: number) {
  switch (id) {
    case 'speed': return `${formatAmount(1.5 ** level)} → ${formatAmount(1.5 ** (level + 1))} steps per second`;
    case 'memory': return `${4 + 2 * level} → ${6 + 2 * level} program slots`;
    case 'land': return `${3 + level}×${3 + level} → ${4 + level}×${4 + level} garden`;
  }
}
