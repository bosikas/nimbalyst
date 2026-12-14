// Spire Siege: an idle battler. Heroes deal damage every second, every fifth
// floor is a timed boss, and ascending trades floors for permanent Embers.
// All rules are pure functions so the component only renders state.

export const spireSiegeSettingsKey = 'sideGameSpireSiege';
export const killsPerFloor = 10;
export const bossSeconds = 30;
export const ascendFloor = 20;
const awayThresholdSeconds = 10;
const awayCapSeconds = 8 * 3600;
const awayEfficiency = 0.5;

export const heroes = [
  { name: 'Squire', cost: 10, dps: 1 },
  { name: 'Archer', cost: 100, dps: 8 },
  { name: 'Hedge mage', cost: 1200, dps: 60 },
  { name: 'Knight', cost: 15000, dps: 450 },
  { name: 'Storm caller', cost: 200000, dps: 3500 },
] as const;

const heroMilestones = [10, 25, 50, 100];
const monsterNames = ['Moss slime', 'Cave moth', 'Rust beetle', 'Bog wisp', 'Stone imp', 'Ash hound', 'Glass golem'];
const bossNames = ['Gate warden', 'Spire tyrant', 'Ember drake', 'Hollow king'];

export interface SpireState {
  version: 1;
  gold: number;
  floor: number;
  highest: number;
  kills: number;
  hp: number;
  bossTime: number;
  pushing: boolean;
  heroes: number[];
  embers: number;
  ascensions: number;
  savedAt: number;
}

export interface SpireAwayReport {
  seconds: number;
  kills: number;
  gold: number;
}

export function isBoss(floor: number) {
  return floor % 5 === 0;
}

export function monsterHp(floor: number) {
  return Math.ceil(10 * 1.45 ** (floor - 1) * (isBoss(floor) ? 10 : 1));
}

export function goldFor(floor: number) {
  return Math.ceil(monsterHp(floor) / 5);
}

export function monsterName(floor: number) {
  return isBoss(floor)
    ? bossNames[(floor / 5 - 1) % bossNames.length]
    : monsterNames[(floor - 1) % monsterNames.length];
}

function spawn(state: SpireState, floor: number): SpireState {
  return { ...state, floor, hp: monsterHp(floor), bossTime: isBoss(floor) ? bossSeconds : 0 };
}

export function newSpire(now: number): SpireState {
  return spawn({
    version: 1, gold: 0, floor: 1, highest: 1, kills: 0, hp: 0, bossTime: 0, pushing: true,
    heroes: heroes.map(() => 0), embers: 0, ascensions: 0, savedAt: now,
  }, 1);
}

function count(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Settings come back from disk, so rebuild every field rather than trusting the shape.
export function loadSpire(saved: unknown, now: number): SpireState {
  const fresh = newSpire(now);
  if (!saved || typeof saved !== 'object') return fresh;
  const data = saved as Partial<Record<keyof SpireState, any>>;
  const floor = Math.max(1, Math.floor(count(data.floor, 1)));
  const loaded: SpireState = {
    ...fresh,
    gold: count(data.gold),
    highest: Math.max(floor, Math.floor(count(data.highest, 1))),
    kills: Math.min(killsPerFloor, Math.floor(count(data.kills))),
    pushing: data.pushing !== false,
    heroes: fresh.heroes.map((_, i) => Math.floor(count(data.heroes?.[i]))),
    embers: Math.floor(count(data.embers)),
    ascensions: Math.floor(count(data.ascensions)),
    savedAt: Math.min(now, count(data.savedAt, now)),
  };
  const spawned = spawn(loaded, floor);
  const hp = count(data.hp, spawned.hp);
  const bossTime = count(data.bossTime, spawned.bossTime);
  return { ...spawned, hp: Math.min(spawned.hp, hp || spawned.hp), bossTime: Math.min(bossSeconds, bossTime || spawned.bossTime) };
}

export function heroCost(id: number, level: number) {
  return Math.ceil(heroes[id].cost * 1.12 ** level);
}

export function heroDps(id: number, level: number) {
  return heroes[id].dps * level * 2 ** heroMilestones.filter(step => level >= step).length;
}

export function nextHeroMilestone(level: number) {
  return heroMilestones.find(step => level < step);
}

export function emberBonus(state: SpireState) {
  return 1 + 0.1 * state.embers;
}

export function teamDps(state: SpireState) {
  return state.heroes.reduce((sum, level, id) => sum + heroDps(id, level), 0) * emberBonus(state);
}

export function tapDamage(state: SpireState) {
  return emberBonus(state) + 0.1 * teamDps(state);
}

export function ascendReward(highest: number) {
  return highest < ascendFloor ? 0 : Math.floor((highest - 10) / 2);
}

function defeat(state: SpireState): SpireState {
  const gold = state.gold + goldFor(state.floor);
  if (isBoss(state.floor)) {
    const floor = state.floor + 1;
    return spawn({ ...state, gold, kills: 0, highest: Math.max(state.highest, floor) }, floor);
  }
  const kills = Math.min(killsPerFloor, state.kills + 1);
  const cleared = state.floor < state.highest || kills >= killsPerFloor;
  if (state.pushing && cleared) {
    const floor = state.floor + 1;
    const highest = Math.max(state.highest, floor);
    return spawn({ ...state, gold, highest, kills: 0 }, floor);
  }
  return spawn({ ...state, gold, kills }, state.floor);
}

// Deals damage to the current monster, carrying overkill into the next one.
export function strike(state: SpireState, damage: number): SpireState {
  let next = state;
  let left = damage;
  for (let fights = 0; left > 0 && fights < 200; fights += 1) {
    if (left < next.hp) return { ...next, hp: next.hp - left };
    left -= next.hp;
    next = defeat(next);
  }
  return next;
}

function tickBoss(state: SpireState, seconds: number): SpireState {
  if (!isBoss(state.floor)) return state;
  const bossTime = state.bossTime - seconds;
  if (bossTime > 0) return { ...state, bossTime };
  return spawn({ ...state, pushing: false, kills: 0 }, state.floor - 1);
}

// Moves the clock to `now`. Short gaps fight normally; longer ones (the panel was
// hidden or the app was closed) farm the last normal floor at half speed.
export function advance(state: SpireState, now: number): { state: SpireState; away?: SpireAwayReport } {
  const elapsed = Math.max(0, (now - state.savedAt) / 1000);
  if (elapsed <= awayThresholdSeconds) {
    return { state: tickBoss(strike({ ...state, savedAt: now }, teamDps(state) * elapsed), elapsed) };
  }
  const floor = isBoss(state.floor) ? state.floor - 1 : state.floor;
  const seconds = Math.min(elapsed, awayCapSeconds);
  const kills = Math.floor(teamDps(state) * seconds * awayEfficiency / monsterHp(floor));
  const gold = kills * goldFor(floor);
  const moved = floor !== state.floor;
  const next = moved
    ? spawn({ ...state, gold: state.gold + gold, savedAt: now, pushing: false, kills: 0 }, floor)
    : { ...state, gold: state.gold + gold, savedAt: now };
  return { state: next, away: kills ? { seconds, kills, gold } : undefined };
}

export function tap(state: SpireState) {
  return strike(state, tapDamage(state));
}

export function hireHero(state: SpireState, id: number) {
  const cost = heroCost(id, state.heroes[id]);
  if (state.gold < cost) return state;
  return { ...state, gold: state.gold - cost, heroes: state.heroes.map((level, i) => i === id ? level + 1 : level) };
}

export function setPushing(state: SpireState, pushing: boolean): SpireState {
  if (!pushing || state.floor >= state.highest) return { ...state, pushing };
  return spawn({ ...state, pushing, kills: 0 }, state.highest);
}

export function ascend(state: SpireState): SpireState {
  const reward = ascendReward(state.highest);
  if (!reward) return state;
  return spawn({
    ...state, gold: 0, highest: 1, kills: 0, pushing: true, heroes: heroes.map(() => 0),
    embers: state.embers + reward, ascensions: state.ascensions + 1,
  }, 1);
}
