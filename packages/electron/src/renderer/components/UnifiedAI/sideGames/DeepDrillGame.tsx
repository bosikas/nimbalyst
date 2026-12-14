import React, { useState } from 'react';
import { useIdleGame } from './useIdleGame';
import { IdleAway, IdleHelp } from './IdleParts';
import {
  advance, artifacts, buyPerk, buyRelic, buyRig, buyUpgrade, deepDrillSettingsKey, depthRate, digOnce,
  digValue, formatAmount, formatDuration, foundArtifacts, headStartMoney, heatRate, incomeRate, loadDrill,
  newPlanet, nextMilestone, offlineCapSeconds, offlineEfficiency, perks, planetBonus,
  planetDepth, planetName, planetReward, planetRule, power, rebore, reboreDepth, reboreReward, relics,
  rigCost, rigOutput, rigs, toggleOverdrive, upgradeCost, upgrades, zoneAt, zones,
  type DrillState, type PerkId, type RelicId, type UpgradeId,
} from './deepDrill';

type Tab = 'rigs' | 'upgrades' | 'rebore' | 'planets';

/** Small rates such as 0.034 m/s need significant digits, not a K/M suffix. */
export function formatRate(value: number) {
  if (value <= 0) return '0';
  return value >= 10 ? formatAmount(value) : value >= 0.01 ? Number(value.toPrecision(2)).toString() : value.toExponential(1);
}

export function DeepDrillGame({ active }: { active: boolean }) {
  const { state, away, dismissAway, update } = useIdleGame(active, { key: deepDrillSettingsKey, load: loadDrill, advance });
  const [tab, setTab] = useState<Tab>('rigs');

  if (!state) return <p className="session-side-game-status" role="status">Loading your mine…</p>;

  const zone = zoneAt(state.depth);
  const nextZone = zones.find(z => z.from > state.depth);
  const tabs: [Tab, string][] = [
    ['rigs', 'Rigs'], ['upgrades', 'Upgrades'],
    ['rebore', `Rebore${state.cores ? ` (${formatAmount(state.cores)})` : ''}`],
    ['planets', `Planets${state.shards ? ` (${state.shards})` : ''}`],
  ];

  return (
    <div className="deep-drill-game">
      <IdleHelp>
        Rigs give digging power. Power earns money from ore, and deeper zones pay more, but rock gets harder the deeper you go. Overdrive triples power until the drill overheats. Rebore for Cores, then move to a new planet for Star Shards. Artifacts at record depths are yours for good. The mine keeps digging at reduced speed while you are away.
      </IdleHelp>
      {away && <IdleAway seconds={away.seconds} earned={`+${formatAmount(away.depth)} m, +$${formatAmount(away.money)}`} onDismiss={dismissAway} />}
      <div className="deep-drill-shaft" data-zone={zones.indexOf(zone)}>
        <strong aria-label={`Depth ${formatAmount(state.depth)} metres`}>{formatAmount(state.depth)} m</strong>
        <span>{planetName(state.planet)} · {zone.name}{nextZone ? ` · ${nextZone.name} at ${formatAmount(nextZone.from)} m` : ''}</span>
        <div className="idle-game-controls">
          <button type="button" className="arcade-action" onClick={() => update(digOnce)}
            aria-label={`Dig for $${formatAmount(digValue(state))}`}>
            Dig
          </button>
          <button type="button" className="arcade-action" aria-pressed={state.overdrive} disabled={state.overheated}
            onClick={() => update(toggleOverdrive, true)}>
            {state.overheated ? 'Cooling…' : state.overdrive ? 'Overdrive on' : 'Overdrive'}
          </button>
        </div>
        <div className="deep-drill-heat" role="meter" aria-label="Drill heat" aria-valuemin={0} aria-valuemax={100}
          aria-valuenow={Math.round(state.heat)} data-hot={state.overheated}>
          <span style={{ inlineSize: `${state.heat}%` }} />
        </div>
      </div>
      <p className="session-side-game-status" role="status">
        ${formatAmount(state.money)} · {formatRate(depthRate(state))} m/s · ${formatAmount(incomeRate(state))}/s
      </p>
      <div className="idle-game-tabs" role="group" aria-label="Deep Drill sections">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      {tab === 'rigs' && (
        <ul className="idle-game-list">
          {rigs.map((rig, id) => {
            const owned = state.rigs[id];
            const cost = rigCost(id, owned, state);
            const milestone = nextMilestone(owned);
            if (id > 0 && state.rigs[id - 1] === 0 && owned === 0) return null;
            return (
              <li key={rig.name}>
                <button type="button" disabled={state.money < cost} onClick={() => update(s => buyRig(s, id))}
                  aria-label={`Buy ${rig.name} for $${formatAmount(cost)}`}>
                  <span><strong>{rig.name}</strong> ×{owned}</span>
                  <span>${formatAmount(cost)}</span>
                  <small>{formatAmount(rigOutput(id, owned))} power{milestone ? ` · ×2 at ${milestone}` : ''}</small>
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
          <li className="idle-game-note">
            Power {formatAmount(power(state))} · planet ×{formatRate(planetBonus(state))} · heat +{formatRate(heatRate(state))}/s in Overdrive
          </li>
        </ul>
      )}

      {tab === 'rebore' && <ReboreTab state={state} update={update} />}
      {tab === 'planets' && <PlanetsTab state={state} update={update} />}
    </div>
  );
}

type Update = (change: (current: DrillState) => DrillState, persist?: boolean) => void;

function ReboreTab({ state, update }: { state: DrillState; update: Update }) {
  const reward = reboreReward(state);
  return (
    <div className="idle-game-prestige">
      <p>Start this shaft over for Cores. Every unspent Core adds 5% power, and deeper rebores pay far more. Spending Cores on perks lowers that bonus.</p>
      <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(rebore, true)}>
        {reward ? `Rebore for ${formatAmount(reward)} Cores` : `Reach ${formatAmount(reboreDepth)} m to rebore`}
      </button>
      <p className="session-side-game-status">
        {formatAmount(state.cores)} Cores (+{formatAmount(state.cores * 5)}%) · {state.rebores} rebores here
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
  );
}

function PlanetsTab({ state, update }: { state: DrillState; update: Update }) {
  const reward = planetReward(state);
  const found = foundArtifacts(state);
  return (
    <div className="idle-game-prestige">
      <p>
        <strong>{planetName(state.planet)}:</strong> {planetRule(state.planet)} Leaving for {planetName(state.planet + 1)} resets everything except Star Shards, relics and artifacts. Its rock is 8× harder. <em>{planetRule(state.planet + 1)}</em>
      </p>
      <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(newPlanet, true)}>
        {reward ? `Fly to ${planetName(state.planet + 1)} for ${reward} Star Shards` : `Reach ${formatAmount(planetDepth)} m on ${planetName(state.planet)} (best ${formatAmount(state.bestDepth)} m)`}
      </button>
      <ul className="idle-game-list">
        {(Object.keys(relics) as RelicId[]).map(id => {
          const level = state.relics[id];
          const maxed = level >= relics[id].max;
          const cost = relics[id].cost(level);
          return (
            <li key={id}>
              <button type="button" disabled={maxed || state.shards < cost} onClick={() => update(s => buyRelic(s, id), true)}
                aria-label={maxed ? `${relics[id].name}, maxed` : `Buy ${relics[id].name} for ${cost} Star Shards`}>
                <span><strong>{relics[id].name}</strong> {relics[id].max > 1 ? `${level}/${relics[id].max}` : level ? 'owned' : ''}</span>
                <span>{maxed ? 'Max' : `${cost} shards`}</span>
                <small>{relics[id].effect}</small>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="session-side-game-status">Artifacts {found}/{artifacts.length} · record {formatAmount(state.record)} m</p>
      <ul className="deep-drill-artifacts">
        {artifacts.map((artifact, i) => (
          <li key={artifact.name} data-found={i < found} title={i < found ? artifact.effect : `Found at ${formatAmount(artifact.depth)} m`}>
            {i < found ? <><strong>{artifact.name}</strong> {artifact.effect}</> : `??? at ${formatAmount(artifact.depth)} m`}
          </li>
        ))}
      </ul>
    </div>
  );
}

function perkDetail(id: PerkId, state: DrillState) {
  switch (id) {
    case 'headStart': return `Start with $${formatAmount(Math.max(10, headStartMoney(state.perks.headStart)))}`;
    case 'nightShift': return `Away speed ${Math.round(offlineEfficiency(state) * 100)}%`;
    case 'deepStorage': return `Away for up to ${formatDuration(offlineCapSeconds(state))}`;
    default: return perks[id].effect;
  }
}
