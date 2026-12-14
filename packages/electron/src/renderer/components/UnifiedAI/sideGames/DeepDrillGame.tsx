import React, { useEffect, useRef, useState } from 'react';
import {
  advance, buyPerk, buyRig, buyUpgrade, deepDrillSettingsKey, depthRate, digOnce, digPower,
  formatAmount, formatDuration, headStartMoney, loadDrill, nextMilestone, offlineCapSeconds,
  offlineEfficiency, oreValue, perks, rebore, reboreDepth, reboreReward, rigCost, rigOutput, rigs,
  upgradeCost, upgrades, zoneAt, zones,
  type AwayReport, type DrillState, type PerkId, type UpgradeId,
} from './deepDrill';

const tickMs = 250;
const saveMs = 5000;
type Tab = 'rigs' | 'upgrades' | 'rebore';

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  return window.electronAPI?.invoke?.(channel, ...args) ?? Promise.resolve(undefined);
}

function save(state: DrillState) {
  invoke('app-settings:set', deepDrillSettingsKey, state).catch(error =>
    console.error('[DeepDrill] Failed to save progress', error));
}

export function DeepDrillGame({ active }: { active: boolean }) {
  const [state, setState] = useState<DrillState | null>(null);
  const [away, setAway] = useState<AwayReport>();
  const [tab, setTab] = useState<Tab>('rigs');
  const latest = useRef<DrillState | null>(null);
  latest.current = state;

  useEffect(() => {
    let cancelled = false;
    invoke('app-settings:get', deepDrillSettingsKey)
      .catch(error => {
        console.error('[DeepDrill] Failed to load progress', error);
        return undefined;
      })
      .then(saved => {
        if (cancelled) return;
        const result = advance(loadDrill(saved, Date.now()), Date.now());
        setState(result.state);
        setAway(result.away);
      });
    return () => {
      cancelled = true;
      if (latest.current) save(latest.current);
    };
  }, []);

  const loaded = state !== null;
  useEffect(() => {
    if (!active || !loaded) return;
    function tick() {
      setState(current => {
        if (!current) return current;
        const result = advance(current, Date.now());
        if (result.away) setAway(result.away);
        return result.state;
      });
    }
    tick();
    const ticker = setInterval(tick, tickMs);
    const saver = setInterval(() => latest.current && save(latest.current), saveMs);
    function onVisibilityChange() {
      if (document.hidden && latest.current) save(latest.current);
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(ticker);
      clearInterval(saver);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (latest.current) save(latest.current);
    };
  }, [active, loaded]);

  if (!state) return <p className="session-side-game-status" role="status">Loading your mine…</p>;

  function act(change: (current: DrillState) => DrillState, persist = false) {
    setState(current => {
      if (!current) return current;
      const next = change(current);
      if (persist && next !== current) save(next);
      return next;
    });
  }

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
        <div className="deep-drill-away" role="note">
          <span>While you were away ({formatDuration(away.seconds)}): +{formatAmount(away.depth)} m, +${formatAmount(away.money)}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setAway(undefined)}>×</button>
        </div>
      )}
      <div className="deep-drill-shaft" data-zone={zones.indexOf(zone)}>
        <strong aria-label={`Depth ${formatAmount(state.depth)} metres`}>{formatAmount(state.depth)} m</strong>
        <span>{zone.name}{nextZone ? ` · ${nextZone.name} at ${formatAmount(nextZone.from)} m` : ''}</span>
        <button type="button" className="arcade-action deep-drill-dig" onClick={() => act(digOnce)}>
          Dig +{formatAmount(digPower(state))} m
        </button>
      </div>
      <p className="session-side-game-status" role="status">
        ${formatAmount(state.money)} · {formatAmount(rate)} m/s · ${formatAmount(rate * oreValue(state))}/s
      </p>
      <div className="deep-drill-tabs" role="group" aria-label="Deep Drill sections">
        {(['rigs', 'upgrades', 'rebore'] as Tab[]).map(id => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setTab(id)}>
            {id === 'rigs' ? 'Rigs' : id === 'upgrades' ? 'Upgrades' : `Rebore${state.cores ? ` (${state.cores})` : ''}`}
          </button>
        ))}
      </div>

      {tab === 'rigs' && (
        <ul className="deep-drill-list">
          {rigs.map((rig, id) => {
            const owned = state.rigs[id];
            const cost = rigCost(id, owned);
            const milestone = nextMilestone(owned);
            return (
              <li key={rig.name}>
                <button type="button" disabled={state.money < cost} onClick={() => act(s => buyRig(s, id))}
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
              <label className="deep-drill-toggle">
                <input type="checkbox" checked={state.autoBuyOn}
                  onChange={event => act(s => ({ ...s, autoBuyOn: event.target.checked }), true)} />
                Foreman buys rigs
              </label>
            </li>
          )}
        </ul>
      )}

      {tab === 'upgrades' && (
        <ul className="deep-drill-list">
          {(Object.keys(upgrades) as UpgradeId[]).map(id => {
            const cost = upgradeCost(id, state.upgrades[id]);
            return (
              <li key={id}>
                <button type="button" disabled={state.money < cost} onClick={() => act(s => buyUpgrade(s, id), true)}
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
          <button type="button" className="arcade-action" disabled={!reward} onClick={() => act(rebore, true)}>
            {reward ? `Rebore for ${reward} Cores` : `Reach ${formatAmount(reboreDepth)} m to rebore`}
          </button>
          <p className="session-side-game-status">
            {state.cores} Cores (+{state.cores * 5}%) · {state.rebores} rebores
          </p>
          <ul className="deep-drill-list">
            {(Object.keys(perks) as PerkId[]).map(id => {
              const level = state.perks[id];
              const maxed = level >= perks[id].max;
              const cost = perks[id].cost(level);
              return (
                <li key={id}>
                  <button type="button" disabled={maxed || state.cores < cost} onClick={() => act(s => buyPerk(s, id), true)}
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
