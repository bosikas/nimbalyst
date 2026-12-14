import React, { useState } from 'react';
import { useIdleGame } from './useIdleGame';
import {
  advance, buyPerk, buyRig, buyUpgrade, deepDrillSettingsKey, depthRate, digOnce, digPower,
  formatAmount, formatDuration, headStartMoney, loadDrill, nextMilestone, offlineCapSeconds,
  offlineEfficiency, oreValue, perks, rebore, reboreDepth, reboreReward, rigCost, rigOutput, rigs,
  upgradeCost, upgrades, zoneAt, zones,
  type AwayReport, type DrillState, type PerkId, type UpgradeId,
} from './deepDrill';

type Tab = 'rigs' | 'upgrades' | 'rebore';

export function DeepDrillGame({ active }: { active: boolean }) {
  const { state, away, dismissAway, update } = useIdleGame(active, { key: deepDrillSettingsKey, load: loadDrill, advance });
  const [tab, setTab] = useState<Tab>('rigs');

  if (!state) return <p className="session-side-game-status" role="status">Loading your mine…</p>;

  const rate = depthRate(state);
  const zone = zoneAt(state.depth);
  const nextZone = zones.find(z => z.from > state.depth);
  const reward = reboreReward(state.depth);

  return (
    <div className="deep-drill-game">
      <p className="arcade-help">
        Buy rigs to dig deeper and earn ore. Deeper rock pays more. The mine keeps digging at reduced speed while you are away.
      </p>
      {away && (
        <div className="idle-game-away" role="note">
          <span>While you were away ({formatDuration(away.seconds)}): +{formatAmount(away.depth)} m, +${formatAmount(away.money)}</span>
          <button type="button" aria-label="Dismiss" onClick={dismissAway}>×</button>
        </div>
      )}
      <div className="deep-drill-shaft" data-zone={zones.indexOf(zone)}>
        <strong aria-label={`Depth ${formatAmount(state.depth)} metres`}>{formatAmount(state.depth)} m</strong>
        <span>{zone.name}{nextZone ? ` · ${nextZone.name} at ${formatAmount(nextZone.from)} m` : ''}</span>
        <button type="button" className="arcade-action deep-drill-dig" onClick={() => update(digOnce)}>
          Dig +{formatAmount(digPower(state))} m
        </button>
      </div>
      <p className="session-side-game-status" role="status">
        ${formatAmount(state.money)} · {formatAmount(rate)} m/s · ${formatAmount(rate * oreValue(state))}/s
      </p>
      <div className="idle-game-tabs" role="group" aria-label="Deep Drill sections">
        {(['rigs', 'upgrades', 'rebore'] as Tab[]).map(id => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
            {id === 'rigs' ? 'Rigs' : id === 'upgrades' ? 'Upgrades' : `Rebore${state.cores ? ` (${state.cores})` : ''}`}
          </button>
        ))}
      </div>

      {tab === 'rigs' && (
        <ul className="idle-game-list">
          {rigs.map((rig, id) => {
            const owned = state.rigs[id];
            const cost = rigCost(id, owned);
            const milestone = nextMilestone(owned);
            return (
              <li key={rig.name}>
                <button type="button" disabled={state.money < cost} onClick={() => update(s => buyRig(s, id))}
                  aria-label={`Buy ${rig.name} for $${formatAmount(cost)}`}>
                  <span><strong>{rig.name}</strong> ×{owned}</span>
                  <span>${formatAmount(cost)}</span>
                  <small>
                    {formatAmount(rigOutput(id, owned))} m/s{milestone ? ` · ×2 at ${milestone}` : ''}
                  </small>
                </button>
              </li>
            );
          })}
          {state.perks.autoBuy > 0 && (
            <li>
              <label className="idle-game-toggle">
                <input type="checkbox" checked={state.autoBuyOn}
                  onChange={event => update(s => ({ ...s, autoBuyOn: event.target.checked }), true)} />
                Foreman buys rigs
              </label>
            </li>
          )}
        </ul>
      )}

      {tab === 'upgrades' && (
        <ul className="idle-game-list">
          {(Object.keys(upgrades) as UpgradeId[]).map(id => {
            const cost = upgradeCost(id, state.upgrades[id]);
            return (
              <li key={id}>
                <button type="button" disabled={state.money < cost} onClick={() => update(s => buyUpgrade(s, id), true)}
                  aria-label={`Buy ${upgrades[id].name} for $${formatAmount(cost)}`}>
                  <span><strong>{upgrades[id].name}</strong> lv {state.upgrades[id]}</span>
                  <span>${formatAmount(cost)}</span>
                  <small>{upgrades[id].effect}</small>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {tab === 'rebore' && (
        <div className="deep-drill-rebore">
          <p>
            Start the shaft over to earn Cores. Each unspent Core adds 5% to digging. You keep Cores, perks and your record ({formatAmount(state.bestDepth)} m).
          </p>
          <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(rebore, true)}>
            {reward ? `Rebore for ${reward} Cores` : `Reach ${formatAmount(reboreDepth)} m to rebore`}
          </button>
          <p className="session-side-game-status">
            {state.cores} Cores (+{state.cores * 5}%) · {state.rebores} rebores
          </p>
          <ul className="idle-game-list">
            {(Object.keys(perks) as PerkId[]).map(id => {
              const level = state.perks[id];
              const maxed = level >= perks[id].max;
              const cost = perks[id].cost(level);
              return (
                <li key={id}>
                  <button type="button" disabled={maxed || state.cores < cost} onClick={() => update(s => buyPerk(s, id), true)}
                    aria-label={maxed ? `${perks[id].name}, maxed` : `Buy ${perks[id].name} for ${cost} Cores`}>
                    <span><strong>{perks[id].name}</strong> {perks[id].max > 1 ? `${level}/${perks[id].max}` : level ? 'owned' : ''}</span>
                    <span>{maxed ? 'Max' : `${cost} Cores`}</span>
                    <small>{perkDetail(id, state)}</small>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

function perkDetail(id: PerkId, state: DrillState) {
  switch (id) {
    case 'headStart': return `Start with $${formatAmount(headStartMoney(state.perks.headStart))}`;
    case 'nightShift': return `Away speed ${Math.round(offlineEfficiency(state) * 100)}%`;
    case 'deepStorage': return `Away for up to ${formatDuration(offlineCapSeconds(state))}`;
    default: return perks[id].effect;
  }
}
