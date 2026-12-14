import React, { useState } from 'react';
import { useIdleGame } from './useIdleGame';
import { IdleAway, IdleHelp } from './IdleParts';
import { formatAmount } from './deepDrill';
import {
  advance, ascend, ascendFloor, ascendReward, bossLimit, boonOffer, boons, buyEmberPerk, buyStarPerk,
  chooseBoon, emberPerks, heroCost, heroDps, heroes, hireHero, isBoss, isTitan, killsPerFloor, loadSpire,
  monsterHp, monsterName, nextHeroMilestone, rally, setPushing, spireSiegeSettingsKey, starPerks, tap,
  tapDamage, teamDps, transcend, transcendFloor, transcendReward,
  type EmberPerkId, type SpireAwayReport, type SpireState, type StarPerkId,
} from './spireSiege';

type Tab = 'heroes' | 'ascend' | 'transcend';
type Update = (change: (state: SpireState) => SpireState, persist?: boolean) => void;

function awayText(away: SpireAwayReport) {
  const floors = away.floors ? `, ${away.floors} new floors` : '';
  return `+${formatAmount(away.gold)} gold${floors} from ${formatAmount(away.kills)} kills`;
}

export function SpireSiegeGame({ active }: { active: boolean }) {
  const { state, away, dismissAway, update } = useIdleGame(active, { key: spireSiegeSettingsKey, load: loadSpire, advance });
  const [tab, setTab] = useState<Tab>('heroes');
  const [hits, setHits] = useState(0);

  if (!state) return <p className="session-side-game-status" role="status">Climbing the stairs…</p>;

  const boss = isBoss(state.floor);
  const titan = isTitan(state.floor);
  const maxHp = monsterHp(state.floor, state);
  const timeLimit = bossLimit(state);
  const dps = teamDps(state);
  const frontier = state.floor === state.highest;
  const name = monsterName(state.floor);
  const offer = boonOffer(state);

  return (
    <div className="spire-siege-game">
      <IdleHelp>
        Hire heroes to fight on their own and tap the monster to help. Every fifth floor is a timed boss and every 25th a Titan that pays Embers. While you are away the team keeps climbing at half speed until a boss holds it back. Ascend for Embers, then Transcend for Stars once the climb stalls.
      </IdleHelp>
      {away && <IdleAway seconds={away.seconds} earned={awayText(away)} onDismiss={dismissAway} />}
      {offer.length > 0 && (
        <div className="idle-game-prestige spire-siege-boon" role="group" aria-label="Choose a boon">
          <p><strong>Floor {state.pending[0]} beaten.</strong> Pick a boon for this climb.</p>
          <ul className="idle-game-list">
            {offer.map(id => (
              <li key={id}>
                <button type="button" onClick={() => update(s => chooseBoon(s, id), true)} aria-label={`Take ${boons[id].name}`}>
                  <span><strong>{boons[id].name}</strong></span>
                  <small>{boons[id].effect}</small>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="spire-siege-arena" data-boss={boss}>
        <div className="spire-siege-title">
          <span className="spire-siege-floor">Floor {state.floor}{titan ? ' · Titan' : boss ? ' · Boss' : ''}</span>
          <strong>{name}</strong>
        </div>
        <button type="button" className="spire-siege-monster" aria-label={`Attack ${name} for ${formatAmount(tapDamage(state))}`}
          onClick={() => {
            setHits(count => count + 1);
            update(tap);
          }}>
          <svg key={hits} viewBox="0 0 80 72" aria-hidden="true" data-hue={state.floor % 4}>
            {boss && <path d="M18 22 10 4l18 10M62 22l8-18-18 10" fill="currentColor" />}
            {titan && <path d="M24 12 30 0l10 8 10-8 6 12Z" fill="currentColor" />}
            <path d="M8 60q0-46 32-46t32 46q-6 8-16 4-8 6-16 0-8 6-16 0-10 4-16-4Z" fill="currentColor" />
            <circle cx="29" cy="36" r="6" fill="var(--nim-bg)" />
            <circle cx="51" cy="36" r="6" fill="var(--nim-bg)" />
            <circle cx="30" cy="37" r="2.5" fill="var(--nim-text)" />
            <circle cx="52" cy="37" r="2.5" fill="var(--nim-text)" />
          </svg>
        </button>
        <div className="spire-siege-bar" role="meter" aria-label="Monster health"
          aria-valuemin={0} aria-valuemax={maxHp} aria-valuenow={Math.ceil(state.hp)}>
          <span style={{ inlineSize: `${100 * state.hp / maxHp}%` }} />
        </div>
        <small>{formatAmount(Math.ceil(state.hp))} / {formatAmount(maxHp)} HP</small>
        {boss && (
          <div className="spire-siege-bar" data-kind="timer" role="meter" aria-label="Boss timer"
            aria-valuemin={0} aria-valuemax={timeLimit} aria-valuenow={Math.ceil(state.bossTime)}>
            <span style={{ inlineSize: `${100 * state.bossTime / timeLimit}%` }} />
          </div>
        )}
      </div>
      <p className="session-side-game-status" role="status">
        {formatAmount(state.gold)} gold · {formatAmount(dps)} dps{frontier && !boss ? ` · ${state.kills}/${killsPerFloor} to climb` : ''}
      </p>
      <div className="idle-game-controls">
        {state.pushing ? (
          <button type="button" className="arcade-action" onClick={() => update(s => setPushing(s, false), true)}>Stay on this floor</button>
        ) : (
          <button type="button" className="arcade-action" onClick={() => update(s => setPushing(s, true), true)}>
            {isBoss(state.highest) ? 'Fight the boss' : 'Keep climbing'}
          </button>
        )}
        <button type="button" className="arcade-action" disabled={state.rally > 0 || state.rallyCooldown > 0}
          onClick={() => update(rally, true)}>
          {state.rally > 0 ? `Rallied ${Math.ceil(state.rally)} s` : state.rallyCooldown > 0 ? `Rally in ${Math.ceil(state.rallyCooldown)} s` : 'Rally ×2'}
        </button>
      </div>
      <div className="idle-game-tabs" role="group" aria-label="Spire Siege sections">
        <button type="button" aria-pressed={tab === 'heroes'} onClick={() => setTab('heroes')}>Heroes</button>
        <button type="button" aria-pressed={tab === 'ascend'} onClick={() => setTab('ascend')}>
          Ascend{state.embers ? ` (${formatAmount(state.embers)})` : ''}
        </button>
        <button type="button" aria-pressed={tab === 'transcend'} onClick={() => setTab('transcend')}>
          Transcend{state.stars ? ` (${state.stars})` : ''}
        </button>
      </div>

      {tab === 'heroes' && <HeroesTab state={state} update={update} />}
      {tab === 'ascend' && <AscendTab state={state} update={update} />}
      {tab === 'transcend' && <TranscendTab state={state} update={update} />}
    </div>
  );
}

function HeroesTab({ state, update }: { state: SpireState; update: Update }) {
  // Show owned heroes plus the next one to hire, so the list grows as the climb does.
  const owned = state.heroes.findIndex(level => level === 0);
  const shown = heroes.slice(0, owned === -1 ? heroes.length : owned + 1);
  return (
    <>
      {state.boons.length > 0 && (
        <p className="idle-game-note">Boons: {state.boons.map(id => boons[id].name).join(', ')}</p>
      )}
      <ul className="idle-game-list">
        {shown.map((hero, id) => {
          const level = state.heroes[id];
          const cost = heroCost(id, level, state);
          const milestone = nextHeroMilestone(level);
          return (
            <li key={hero.name}>
              <button type="button" disabled={state.gold < cost} onClick={() => update(s => hireHero(s, id))}
                aria-label={`Level up ${hero.name} for ${formatAmount(cost)} gold`}>
                <span><strong>{hero.name}</strong> lv {level}</span>
                <span>{formatAmount(cost)} gold</span>
                <small>{formatAmount(heroDps(id, level))} dps · ×2 at lv {milestone}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function AscendTab({ state, update }: { state: SpireState; update: Update }) {
  const reward = ascendReward(state);
  return (
    <div className="idle-game-prestige">
      <p>
        Leave the spire to earn Embers from your highest floor ({state.highest}). Every unspent Ember adds 10% damage, and the reward grows fast past floor 75. Gold, heroes, boons and floors start over.
      </p>
      <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(ascend, true)}>
        {reward ? `Ascend for ${formatAmount(reward)} Embers` : `Reach floor ${ascendFloor} to ascend`}
      </button>
      <p className="session-side-game-status">
        {formatAmount(state.embers)} Embers (+{formatAmount(state.embers * 10)}%) · {state.ascensions} ascensions
      </p>
      <ul className="idle-game-list">
        {(Object.keys(emberPerks) as EmberPerkId[]).map(id => {
          const perk = emberPerks[id];
          const level = state.emberPerks[id];
          const maxed = level >= perk.max;
          const cost = perk.cost(level);
          return (
            <li key={id}>
              <button type="button" disabled={maxed || state.embers < cost} onClick={() => update(s => buyEmberPerk(s, id), true)}
                aria-label={maxed ? `${perk.name}, maxed` : `Buy ${perk.name} for ${cost} Embers`}>
                <span><strong>{perk.name}</strong> {perk.max > 1 ? `${level}/${perk.max}` : level ? 'owned' : ''}</span>
                <span>{maxed ? 'Max' : `${cost} Embers`}</span>
                <small>{perk.effect}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function TranscendTab({ state, update }: { state: SpireState; update: Update }) {
  const reward = transcendReward(state);
  return (
    <div className="idle-game-prestige">
      <p>
        Give up every Ember and Ember perk for Stars. Stars come from your highest floor past {transcendFloor} and from all the Embers earned since the last transcendence.
      </p>
      <button type="button" className="arcade-action" disabled={!reward} onClick={() => update(transcend, true)}>
        {reward ? `Transcend for ${reward} Stars` : `Reach floor ${transcendFloor} to transcend`}
      </button>
      <p className="session-side-game-status">
        {state.stars} Stars · {state.transcends} transcendences
      </p>
      <ul className="idle-game-list">
        {(Object.keys(starPerks) as StarPerkId[]).map(id => {
          const perk = starPerks[id];
          const level = state.starPerks[id];
          const maxed = level >= perk.max;
          const cost = perk.cost(level);
          return (
            <li key={id}>
              <button type="button" disabled={maxed || state.stars < cost} onClick={() => update(s => buyStarPerk(s, id), true)}
                aria-label={maxed ? `${perk.name}, maxed` : `Buy ${perk.name} for ${cost} Stars`}>
                <span><strong>{perk.name}</strong> {perk.max > 1 ? `${level}/${perk.max}` : level ? 'owned' : ''}</span>
                <span>{maxed ? 'Max' : `${cost} Stars`}</span>
                <small>{perk.effect}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
