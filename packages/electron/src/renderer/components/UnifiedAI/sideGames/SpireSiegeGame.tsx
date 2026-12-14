import React, { useEffect, useRef, useState } from 'react';
import { formatAmount, formatDuration } from './deepDrill';
import {
  advance, ascend, ascendFloor, ascendReward, bossSeconds, heroCost, heroDps, heroes, hireHero,
  isBoss, killsPerFloor, loadSpire, monsterHp, monsterName, nextHeroMilestone, setPushing,
  spireSiegeSettingsKey, tap, tapDamage, teamDps,
  type SpireAwayReport, type SpireState,
} from './spireSiege';

const tickMs = 250;
const saveMs = 5000;
type Tab = 'heroes' | 'ascend';

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  return window.electronAPI?.invoke?.(channel, ...args) ?? Promise.resolve(undefined);
}

function save(state: SpireState) {
  invoke('app-settings:set', spireSiegeSettingsKey, state).catch(error =>
    console.error('[SpireSiege] Failed to save progress', error));
}

export function SpireSiegeGame({ active }: { active: boolean }) {
  const [state, setState] = useState<SpireState | null>(null);
  const [away, setAway] = useState<SpireAwayReport>();
  const [tab, setTab] = useState<Tab>('heroes');
  const [hits, setHits] = useState(0);
  const latest = useRef<SpireState | null>(null);
  latest.current = state;

  useEffect(() => {
    let cancelled = false;
    invoke('app-settings:get', spireSiegeSettingsKey)
      .catch(error => {
        console.error('[SpireSiege] Failed to load progress', error);
        return undefined;
      })
      .then(saved => {
        if (cancelled) return;
        const result = advance(loadSpire(saved, Date.now()), Date.now());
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

  if (!state) return <p className="session-side-game-status" role="status">Climbing the stairs…</p>;

  function update(change: (current: SpireState) => SpireState, persist = false) {
    setState(current => {
      if (!current) return current;
      const next = change(current);
      if (persist && next !== current) save(next);
      return next;
    });
  }

  const boss = isBoss(state.floor);
  const maxHp = monsterHp(state.floor);
  const dps = teamDps(state);
  const frontier = state.floor === state.highest;
  const reward = ascendReward(state.highest);
  const name = monsterName(state.floor);

  return (
    <div className="spire-siege-game">
      <p className="arcade-help">
        Hire heroes to fight on their own and tap the monster to help. Every fifth floor is a boss with {bossSeconds} seconds on the clock. Heroes keep farming at half speed while you are away.
      </p>
      {away && (
        <div className="idle-game-away" role="note">
          <span>While you were away ({formatDuration(away.seconds)}): {formatAmount(away.kills)} monsters, +{formatAmount(away.gold)} gold</span>
          <button type="button" aria-label="Dismiss" onClick={() => setAway(undefined)}>×</button>
        </div>
      )}
      <div className="spire-siege-arena" data-boss={boss}>
        <span className="spire-siege-floor">Floor {state.floor}{boss ? ' · Boss' : ''}</span>
        <button type="button" className="spire-siege-monster" aria-label={`Attack ${name} for ${formatAmount(tapDamage(state))}`}
          onClick={() => {
            setHits(count => count + 1);
            update(tap);
          }}>
          <svg key={hits} viewBox="0 0 80 72" aria-hidden="true" data-hue={state.floor % 4}>
            {boss && <path d="M18 22 10 4l18 10M62 22l8-18-18 10" fill="currentColor" />}
            <path d="M8 60q0-46 32-46t32 46q-6 8-16 4-8 6-16 0-8 6-16 0-10 4-16-4Z" fill="currentColor" />
            <circle cx="29" cy="36" r="6" fill="var(--nim-bg)" />
            <circle cx="51" cy="36" r="6" fill="var(--nim-bg)" />
            <circle cx="30" cy="37" r="2.5" fill="var(--nim-text)" />
            <circle cx="52" cy="37" r="2.5" fill="var(--nim-text)" />
          </svg>
        </button>
        <strong>{name}</strong>
        <div className="spire-siege-bar" role="meter" aria-label="Monster health"
          aria-valuemin={0} aria-valuemax={maxHp} aria-valuenow={Math.ceil(state.hp)}>
          <span style={{ inlineSize: `${100 * state.hp / maxHp}%` }} />
        </div>
        <small>{formatAmount(Math.ceil(state.hp))} / {formatAmount(maxHp)} HP</small>
        {boss && (
          <div className="spire-siege-bar" data-kind="timer" role="meter" aria-label="Boss timer"
            aria-valuemin={0} aria-valuemax={bossSeconds} aria-valuenow={Math.ceil(state.bossTime)}>
            <span style={{ inlineSize: `${100 * state.bossTime / bossSeconds}%` }} />
          </div>
        )}
      </div>
      <p className="session-side-game-status" role="status">
        {formatAmount(state.gold)} gold · {formatAmount(dps)} dps{frontier && !boss ? ` · ${state.kills}/${killsPerFloor} to climb` : ''}
      </p>
      {state.pushing ? (
        <button type="button" className="arcade-action" onClick={() => update(s => setPushing(s, false), true)}>Stay on this floor</button>
      ) : (
        <button type="button" className="arcade-action" onClick={() => update(s => setPushing(s, true), true)}>
          {isBoss(state.highest) ? 'Fight the boss' : 'Keep climbing'}
        </button>
      )}
      <div className="idle-game-tabs" role="group" aria-label="Spire Siege sections">
        <button type="button" aria-pressed={tab === 'heroes'} onClick={() => setTab('heroes')}>Heroes</button>
        <button type="button" aria-pressed={tab === 'ascend'} onClick={() => setTab('ascend')}>
          Ascend{state.embers ? ` (${state.embers})` : ''}
        </button>
      </div>

      {tab === 'heroes' && (
        <ul className="idle-game-list">
          {heroes.map((hero, id) => {
            const level = state.heroes[id];
            const cost = heroCost(id, level);
            const milestone = nextHeroMilestone(level);
            return (
              <li key={hero.name}>
                <button type="button" disabled={state.gold < cost} onClick={() => update(s => hireHero(s, id))}
                  aria-label={`Level up ${hero.name} for ${formatAmount(cost)} gold`}>
                  <span><strong>{hero.name}</strong> lv {level}</span>
                  <span>{formatAmount(cost)} gold</span>
                  <small>{formatAmount(heroDps(id, level))} dps{milestone ? ` · ×2 at lv ${milestone}` : ''}</small>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {tab === 'ascend' && (
        <div className="spire-siege-ascend">
          <p>
            Leave the spire to earn Embers from your highest floor ({state.highest}). Each Ember adds 10% to all damage for good. Gold, heroes and floors start over.
          </p>
          <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(ascend, true)}>
            {reward ? `Ascend for ${reward} Embers` : `Reach floor ${ascendFloor} to ascend`}
          </button>
          <p className="session-side-game-status">
            {state.embers} Embers (+{state.embers * 10}%) · {state.ascensions} ascensions
          </p>
        </div>
      )}
    </div>
  );
}
