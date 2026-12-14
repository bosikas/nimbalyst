import React, { useMemo, useState } from 'react';
import { useIdleGame } from './useIdleGame';
import { IdleAway, IdleHelp } from './IdleParts';
import { formatAmount } from './deepDrill';
import {
  addInstruction, advance, blueprintPerks, buyBlueprintPerk, buyUpgrade, clearProgram, crops, gridSize,
  instructionHelp, instructions, littleAutomatonSettingsKey, loadAutomaton, programRate, programSlots,
  removeInstruction, sellFarm, sellFarmCoins, sellFarmReward, stepsPerSecond, unlockInstruction, upgrades,
  type AutomatonState, type BlueprintPerkId, type InstructionId, type UpgradeId,
} from './littleAutomaton';

type Tab = 'program' | 'shop' | 'farm';
type Update = (change: (state: AutomatonState) => AutomatonState, persist?: boolean) => void;
const instructionIds = Object.keys(instructions) as InstructionId[];

export function LittleAutomatonGame({ active }: { active: boolean }) {
  const { state, away, dismissAway, update } = useIdleGame(active, {
    key: littleAutomatonSettingsKey, load: loadAutomaton, advance,
  });
  const [tab, setTab] = useState<Tab>('program');
  const programKey = state ? `${state.program.join()}|${JSON.stringify(state.levels)}|${JSON.stringify(state.perks)}|${state.blueprints}` : '';
  // The estimate replays ten minutes of the program, so only redo it when the program or robot changes.
  const rate = useMemo(() => state ? programRate(state) : 0, [programKey]);

  if (!state) return <p className="session-side-game-status" role="status">Booting the robot…</p>;

  const size = gridSize(state);
  const slots = programSlots(state);
  const full = state.program.length >= slots;
  const locked = instructionIds.filter(id => !state.unlocked.includes(id));

  return (
    <div className="little-automaton-game">
      <IdleHelp>
        Build a program from the tiles below. The robot runs it in a loop: plant, wait for crops to ripen, harvest and sell. Harvesting the same crop from a cell twice in a row wears the soil, so rotate crops or compost. Better programs earn more, even while you are away. Sell the farm for Blueprints once it has earned enough.
      </IdleHelp>
      {away && <IdleAway seconds={away.seconds} earned={`+${formatAmount(away.coins)} coins`} onDismiss={dismissAway} />}
      <div className="little-automaton-garden" style={{ gridTemplateColumns: `repeat(${size}, 1fr)` }}
        role="img" aria-label={`Garden, ${state.cells.filter(cell => cell.crop).length} of ${state.cells.length} cells planted`}>
        {state.cells.map((cell, i) => (
          <span key={i} data-robot={i === state.robot} data-crop={cell.crop ?? undefined} data-ripe={!!cell.crop && cell.grow === 0}
            style={{ '--soil': cell.soil } as React.CSSProperties}>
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
        <button type="button" aria-pressed={tab === 'farm'} onClick={() => setTab('farm')}>
          Farm{state.blueprints ? ` (${state.blueprints})` : ''}
        </button>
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
                  <small>{upgradeDetail(id, state)}</small>
                </button>
              </li>
            );
          })}
          {locked.map(id => (
            <li key={id}>
              <button type="button" disabled={state.coins < instructions[id].price} onClick={() => update(s => unlockInstruction(s, id), true)}
                aria-label={`Unlock ${instructions[id].label} for ${formatAmount(instructions[id].price)} coins`}>
                <span><strong>{instructions[id].label}</strong> tile</span>
                <span>{formatAmount(instructions[id].price)} coins</span>
                <small>{instructionHelp[id]}</small>
              </button>
            </li>
          ))}
        </ul>
      )}

      {tab === 'farm' && <FarmTab state={state} update={update} />}
    </div>
  );
}

function FarmTab({ state, update }: { state: AutomatonState; update: Update }) {
  const reward = sellFarmReward(state);
  return (
    <div className="idle-game-prestige">
      <p>
        Sell this farm to start over for Blueprints. Every unspent Blueprint makes crops sell for 5% more. The more the farm has earned, the more it fetches.
      </p>
      <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(sellFarm, true)}>
        {reward ? `Sell the farm for ${reward} Blueprints` : `Earn ${formatAmount(sellFarmCoins)} coins to sell (${formatAmount(state.earned)} so far)`}
      </button>
      <p className="session-side-game-status">
        {state.blueprints} Blueprints · {state.farmsSold} farms sold
      </p>
      <ul className="idle-game-list">
        {(Object.keys(blueprintPerks) as BlueprintPerkId[]).map(id => {
          const perk = blueprintPerks[id];
          const level = state.perks[id];
          const maxed = level >= perk.max;
          const cost = perk.cost(level);
          return (
            <li key={id}>
              <button type="button" disabled={maxed || state.blueprints < cost} onClick={() => update(s => buyBlueprintPerk(s, id), true)}
                aria-label={maxed ? `${perk.name}, maxed` : `Buy ${perk.name} for ${cost} Blueprints`}>
                <span><strong>{perk.name}</strong> {perk.max > 1 ? `${level}/${perk.max}` : level ? 'owned' : ''}</span>
                <span>{maxed ? 'Max' : `${cost} Blueprints`}</span>
                <small>{perk.effect}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function upgradeDetail(id: UpgradeId, state: AutomatonState) {
  const level = state.levels[id];
  switch (id) {
    case 'speed': {
      const next = { ...state, levels: { ...state.levels, speed: level + 1 } };
      return `${formatAmount(stepsPerSecond(state))} → ${formatAmount(stepsPerSecond(next))} steps per second`;
    }
    case 'memory': return `${4 + 2 * level} → ${6 + 2 * level} program slots`;
    case 'land': return `${3 + level}×${3 + level} → ${4 + level}×${4 + level} garden`;
  }
}
