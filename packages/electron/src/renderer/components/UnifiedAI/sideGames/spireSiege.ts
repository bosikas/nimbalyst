// Spire Siege: an idle battler. Heroes deal damage every second, every fifth
// floor is a timed boss and every 25th a Titan. Beating a boss for the first
// time offers a choice of boons for this climb. Three layers of progress:
// heroes, Ascend (Embers) and Transcend (Stars).
// All rules are pure functions so the component only renders state.

export const spireSiegeSettingsKey = 'sideGameSpireSiege';
export const killsPerFloor = 10;
export const bossSeconds = 30;
export const ascendFloor = 20;
export const transcendFloor = 125;
const awayThresholdSeconds = 10;
const awayCapSeconds = 8 * 3600;
const awayEfficiency = 0.5;
const rallySeconds = 15;
const rallyRecharge = 60;
/** `pace` scales all gold; the game is tuned for a visit every six hours. */
export const tuning = { hp: 1.35, cost: 1.08, pace: 0.1, ember: 1.04 };

export const heroes = [
  { name: 'Squire', cost: 10, dps: 1 },
  { name: 'Archer', cost: 100, dps: 8 },
  { name: 'Hedge mage', cost: 1200, dps: 60 },
  { name: 'Knight', cost: 15000, dps: 450 },
  { name: 'Storm caller', cost: 200000, dps: 3500 },
  { name: 'Dragon rider', cost: 3e6, dps: 30000 },
  { name: 'Archmage', cost: 5e7, dps: 250000 },
  { name: 'Sun knight', cost: 1e9, dps: 2.5e6 },
] as const;

const monsterNames = ['Moss slime', 'Cave moth', 'Rust beetle', 'Bog wisp', 'Stone imp', 'Ash hound', 'Glass golem'];
const bossNames = ['Gate warden', 'Spire tyrant', 'Ember drake', 'Hollow king'];
const titanNames = ['Titan of Rust', 'Titan of Ash', 'Titan of Glass', 'Titan of Night'];

export const boons = {
  whetstone: { name: 'Whetstone', effect: 'Heroes deal 30% more damage' },
  greed: { name: 'Greed', effect: 'Gold +40%' },
  hourglass: { name: 'Hourglass', effect: 'Boss timer +8 s' },
  keenEye: { name: 'Keen eye', effect: 'Every 5th tap deals ×10' },
  haggler: { name: 'Haggler', effect: 'Heroes cost 10% less' },
  momentum: { name: 'Momentum', effect: 'Each kill on a floor adds 3% damage' },
  warCry: { name: 'War cry', effect: 'Rally lasts twice as long' },
  giantSlayer: { name: 'Giant slayer', effect: 'Bosses have 25% less health' },
  bounty: { name: 'Bounty', effect: 'Bosses drop 5× gold' },
  frenzy: { name: 'Frenzy', effect: 'Taps deal double damage' },
} as const;
export type BoonId = keyof typeof boons;
const boonIds = Object.keys(boons) as BoonId[];

export const emberPerks = {
  warHorn: { name: 'War horn', effect: 'Boss timer +5 s', max: 4, cost: (level: number) => 2 * (level + 1) },
  banners: { name: 'Banners', effect: 'Rally recharges 10 s faster', max: 4, cost: (level: number) => 2 * (level + 1) },
  warChest: { name: 'War chest', effect: 'Start each climb with gold', max: 5, cost: (level: number) => 3 * (level + 1) },
  scouts: { name: 'Scouts', effect: 'Away gold +25%', max: 4, cost: (level: number) => 3 * (level + 1) },
  quartermaster: { name: 'Quartermaster', effect: 'Levels the cheapest hero for you', max: 1, cost: () => 8 },
} as const;
export type EmberPerkId = keyof typeof emberPerks;

export const starPerks = {
  starfire: { name: 'Starfire', effect: 'All damage ×2', max: 10, cost: (level: number) => 2 ** level },
  goldenAge: { name: 'Golden age', effect: 'Gold ×2', max: 10, cost: (level: number) => 2 ** level },
  embersong: { name: 'Embersong', effect: 'Ember gain +50%', max: 6, cost: (level: number) => level + 1 },
  thirdChoice: { name: 'Third road', effect: 'Boss boons offer three choices', max: 1, cost: () => 3 },
  drillmaster: { name: 'Drillmaster', effect: 'Every transcendence starts with the Quartermaster', max: 1, cost: () => 3 },
} as const;
export type StarPerkId = keyof typeof starPerks;

export interface SpireState {
  version: 2;
  gold: number;
  floor: number;
  highest: number;
  kills: number;
  hp: number;
  bossTime: number;
  pushing: boolean;
  heroes: number[];
  taps: number;
  boons: BoonId[];
  /** Boss floors beaten for the first time whose boon is still to be chosen. */
  pending: number[];
  rally: number;
  rallyCooldown: number;
  embers: number;
  ascensions: number;
  emberPerks: Record<EmberPerkId, number>;
  /** Embers gained since the last transcendence, spent or not. */
  embersEarned: number;
  stars: number;
  starPerks: Record<StarPerkId, number>;
  transcends: number;
  savedAt: number;
}

export interface SpireAwayReport {
  seconds: number;
  kills: number;
  gold: number;
  /** New floors reached while away. */
  floors: number;
}

const zeroEmberPerks = (): Record<EmberPerkId, number> => ({ warHorn: 0, banners: 0, warChest: 0, scouts: 0, quartermaster: 0 });

export function isBoss(floor: number) {
  return floor % 5 === 0;
}

export function isTitan(floor: number) {
  return floor % 25 === 0;
}

const hasBoon = (state: Pick<SpireState, 'boons'> | undefined, id: BoonId) => !!state?.boons.includes(id);

export function monsterHp(floor: number, state?: Pick<SpireState, 'boons'>) {
  const boss = isBoss(floor) ? 10 * (isTitan(floor) ? 3 : 1) * (hasBoon(state, 'giantSlayer') ? 0.75 : 1) : 1;
  return Math.ceil(10 * tuning.hp ** (floor - 1) * boss);
}

export function bossLimit(state: SpireState, floor = state.floor) {
  return bossSeconds + (isTitan(floor) ? 15 : 0) + 5 * state.emberPerks.warHorn + (hasBoon(state, 'hourglass') ? 8 : 0);
}

export function goldFor(state: SpireState, floor = state.floor) {
  return tuning.pace * Math.ceil(10 * tuning.hp ** (floor - 1) / 5 * (isBoss(floor) ? 10 : 1))
    * (hasBoon(state, 'greed') ? 1.4 : 1) * (isBoss(floor) && hasBoon(state, 'bounty') ? 5 : 1)
    * 2 ** state.starPerks.goldenAge;
}

export function monsterName(floor: number) {
  if (isTitan(floor)) return titanNames[(floor / 25 - 1) % titanNames.length];
  return isBoss(floor)
    ? bossNames[(floor / 5 - 1) % bossNames.length]
    : monsterNames[(floor - 1) % monsterNames.length];
}

function spawn(state: SpireState, floor: number): SpireState {
  return { ...state, floor, hp: monsterHp(floor, state), bossTime: isBoss(floor) ? bossLimit(state, floor) : 0 };
}

function freshClimb() {
  return {
    floor: 1, highest: 1, kills: 0, pushing: true, heroes: heroes.map(() => 0), taps: 0,
    boons: [] as BoonId[], pending: [] as number[], rally: 0, rallyCooldown: 0,
  };
}

export function newSpire(now: number): SpireState {
  return spawn({
    version: 2, gold: 0, hp: 0, bossTime: 0, ...freshClimb(),
    embers: 0, ascensions: 0, emberPerks: zeroEmberPerks(), embersEarned: 0,
    stars: 0, starPerks: { starfire: 0, goldenAge: 0, embersong: 0, thirdChoice: 0, drillmaster: 0 }, transcends: 0,
    savedAt: now,
  }, 1);
}

function count(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function levels<K extends string>(defs: Record<K, { max: number }>, saved: any) {
  return Object.fromEntries((Object.keys(defs) as K[]).map(id =>
    [id, Math.min(defs[id].max, Math.floor(count(saved?.[id])))])) as Record<K, number>;
}

// Settings come back from disk, so rebuild every field rather than trusting the shape.
export function loadSpire(saved: unknown, now: number): SpireState {
  const fresh = newSpire(now);
  if (!saved || typeof saved !== 'object') return fresh;
  const data = saved as Partial<Record<keyof SpireState, any>>;
  const floor = Math.max(1, Math.floor(count(data.floor, 1)));
  const embers = Math.floor(count(data.embers));
  const loaded: SpireState = {
    ...fresh,
    gold: count(data.gold),
    highest: Math.max(floor, Math.floor(count(data.highest, 1))),
    kills: Math.min(killsPerFloor, Math.floor(count(data.kills))),
    pushing: data.pushing !== false,
    heroes: fresh.heroes.map((_, i) => Math.floor(count(data.heroes?.[i]))),
    taps: Math.floor(count(data.taps)),
    boons: Array.isArray(data.boons) ? [...new Set(data.boons.filter((id: unknown): id is BoonId => typeof id === 'string' && id in boons))] : [],
    pending: Array.isArray(data.pending) ? data.pending.filter((f: unknown) => typeof f === 'number' && isBoss(f)) : [],
    rally: Math.min(rallySeconds * 2, count(data.rally)),
    rallyCooldown: Math.min(rallyRecharge, count(data.rallyCooldown)),
    embers,
    ascensions: Math.floor(count(data.ascensions)),
    emberPerks: levels(emberPerks, data.emberPerks),
    embersEarned: Math.max(embers, Math.floor(count(data.embersEarned))),
    stars: Math.floor(count(data.stars)),
    starPerks: levels(starPerks, data.starPerks),
    transcends: Math.floor(count(data.transcends)),
    savedAt: Math.min(now, count(data.savedAt, now)),
  };
  const spawned = spawn(loaded, floor);
  const hp = count(data.hp, spawned.hp);
  const bossTime = count(data.bossTime, spawned.bossTime);
  return { ...spawned, hp: Math.min(spawned.hp, hp || spawned.hp), bossTime: Math.min(spawned.bossTime, bossTime || spawned.bossTime) };
}

export function heroCost(id: number, level: number, state?: Pick<SpireState, 'boons'>) {
  return Math.ceil(heroes[id].cost * tuning.cost ** level * (hasBoon(state, 'haggler') ? 0.9 : 1));
}

function heroDoublings(level: number) {
  return (level >= 10 ? 1 : 0) + Math.floor(level / 25);
}

export function heroDps(id: number, level: number) {
  return heroes[id].dps * level * 2 ** heroDoublings(level);
}

export function nextHeroMilestone(level: number) {
  return level < 10 ? 10 : (Math.floor(level / 25) + 1) * 25;
}

export function emberBonus(state: SpireState) {
  return 1 + 0.1 * state.embers;
}

export function teamDps(state: SpireState) {
  return state.heroes.reduce((sum, level, id) => sum + heroDps(id, level), 0) * emberBonus(state)
    * 2 ** state.starPerks.starfire * (hasBoon(state, 'whetstone') ? 1.3 : 1)
    * (hasBoon(state, 'momentum') ? 1 + 0.03 * state.kills : 1) * (state.rally > 0 ? 2 : 1);
}

export function tapDamage(state: SpireState) {
  const crit = hasBoon(state, 'keenEye') && (state.taps + 1) % 5 === 0 ? 10 : 1;
  return (emberBonus(state) + 0.1 * teamDps(state)) * (hasBoon(state, 'frenzy') ? 2 : 1) * crit;
}

export function rallyLength(state: SpireState) {
  return rallySeconds * (hasBoon(state, 'warCry') ? 2 : 1);
}

export function rallyRechargeTime(state: SpireState) {
  return rallyRecharge - 10 * state.emberPerks.banners;
}

function emberGain(state: SpireState, base: number) {
  return Math.floor(base * (1 + 0.5 * state.starPerks.embersong));
}

export function ascendReward(state: SpireState) {
  return state.highest < ascendFloor ? 0 : emberGain(state, state.highest ** 2 / 100 * tuning.ember ** Math.max(0, state.highest - 75));
}

export function titanEmbers(state: SpireState, floor: number) {
  return emberGain(state, floor / 5);
}

export function transcendReward(state: SpireState) {
  return state.highest < transcendFloor ? 0
    : Math.floor(2 * 1.1 ** (state.highest - transcendFloor) + Math.sqrt(state.embersEarned / 100));
}

export function warChestGold(level: number) {
  return level === 0 ? 0 : 100 * 10 ** (level - 1);
}

/** The boons offered for a boss floor: a fixed pick from those not yet taken. */
export function boonOffer(state: SpireState, floor = state.pending[0]): BoonId[] {
  if (floor === undefined) return [];
  const open = boonIds.filter(id => !state.boons.includes(id));
  const size = Math.min(open.length, state.starPerks.thirdChoice ? 3 : 2);
  const start = (floor * 7) % Math.max(1, open.length);
  return Array.from({ length: size }, (_, i) => open[(start + i) % open.length]);
}

function defeat(state: SpireState): SpireState {
  const gold = state.gold + goldFor(state);
  if (isBoss(state.floor)) {
    const floor = state.floor + 1;
    const first = floor > state.highest;
    let next: SpireState = { ...state, gold, kills: 0, highest: Math.max(state.highest, floor) };
    if (first && boonIds.some(id => !state.boons.includes(id))) next = { ...next, pending: [...state.pending, state.floor] };
    if (first && isTitan(state.floor)) {
      const embers = titanEmbers(state, state.floor);
      next = { ...next, embers: state.embers + embers, embersEarned: state.embersEarned + embers };
    }
    return spawn(next, floor);
  }
  const kills = Math.min(killsPerFloor, state.kills + 1);
  const cleared = state.floor < state.highest || kills >= killsPerFloor;
  if (state.pushing && cleared) {
    const floor = state.floor + 1;
    return spawn({ ...state, gold, highest: Math.max(state.highest, floor), kills: 0 }, floor);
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

function tickTimers(state: SpireState, seconds: number): SpireState {
  const timers = { ...state, rally: Math.max(0, state.rally - seconds), rallyCooldown: Math.max(0, state.rallyCooldown - seconds) };
  if (!isBoss(state.floor)) return timers;
  const bossTime = state.bossTime - seconds;
  if (bossTime > 0) return { ...timers, bossTime };
  return spawn({ ...timers, pushing: false, kills: 0 }, state.floor - 1);
}

function cheapestHero(state: SpireState) {
  let best = 0;
  for (let id = 1; id < heroes.length; id += 1) {
    if (heroCost(id, state.heroes[id], state) < heroCost(best, state.heroes[best], state)) best = id;
  }
  return best;
}

function autoLevel(state: SpireState) {
  if (!state.emberPerks.quartermaster) return state;
  let next = state;
  for (let bought = 0; bought < 20; bought += 1) {
    const after = hireHero(next, cheapestHero(next));
    if (after === next) break;
    next = after;
  }
  return next;
}

// Moves the clock to `now`. Short gaps fight normally. Longer ones (the panel was
// hidden or the app was closed) fight at half speed: the team keeps climbing while it
// is pushing, stops at a boss it cannot beat in time, then farms the floor below.
export function advance(state: SpireState, now: number): { state: SpireState; away?: SpireAwayReport } {
  const elapsed = Math.max(0, (now - state.savedAt) / 1000);
  if (elapsed <= awayThresholdSeconds) {
    const fought = tickTimers(strike({ ...state, savedAt: now }, teamDps(state) * elapsed), elapsed);
    return { state: autoLevel(fought) };
  }
  const seconds = Math.min(elapsed, awayCapSeconds);
  let next: SpireState = { ...state, rally: 0, rallyCooldown: 0, savedAt: now };
  const dps = teamDps(next) * awayEfficiency;
  let left = seconds;
  let kills = 0;
  for (let fights = 0; next.pushing && dps > 0 && fights < 5000; fights += 1) {
    const time = next.hp / dps;
    if (isBoss(next.floor) && time > bossLimit(next)) {
      next = spawn({ ...next, pushing: false, kills: 0 }, next.floor - 1);
      break;
    }
    if (time > left) break;
    left -= time;
    next = defeat(next);
    kills += 1;
  }
  if (isBoss(next.floor)) next = spawn({ ...next, pushing: false, kills: 0 }, next.floor - 1);
  const farmed = dps > 0 ? Math.floor(dps * left / monsterHp(next.floor, next)) : 0;
  kills += farmed;
  const climbed = next.gold - state.gold;
  const gold = (climbed + farmed * goldFor(next)) * (1 + 0.25 * state.emberPerks.scouts);
  next = { ...next, gold: state.gold + gold };
  return { state: next, away: kills ? { seconds, kills, gold, floors: next.highest - state.highest } : undefined };
}

/** Taps pay full gold; only the heroes' idle kills are slowed by `tuning.pace`. */
export function tap(state: SpireState) {
  const struck = strike(state, tapDamage(state));
  // Round away the float error the division leaves, so 10 gold buys a 10-gold hero.
  const earned = Math.round((struck.gold - state.gold) / tuning.pace * 1e6) / 1e6;
  return { ...struck, gold: state.gold + earned, taps: state.taps + 1 };
}

export function hireHero(state: SpireState, id: number) {
  const cost = heroCost(id, state.heroes[id], state);
  if (state.gold < cost) return state;
  return { ...state, gold: state.gold - cost, heroes: state.heroes.map((level, i) => i === id ? level + 1 : level) };
}

export function setPushing(state: SpireState, pushing: boolean): SpireState {
  if (!pushing || state.floor >= state.highest) return { ...state, pushing };
  return spawn({ ...state, pushing, kills: 0 }, state.highest);
}

export function rally(state: SpireState): SpireState {
  if (state.rally > 0 || state.rallyCooldown > 0) return state;
  return { ...state, rally: rallyLength(state), rallyCooldown: rallyRechargeTime(state) };
}

export function chooseBoon(state: SpireState, id: BoonId): SpireState {
  if (!boonOffer(state).includes(id)) return state;
  const boons = [...state.boons, id];
  const pending = state.pending.slice(1).filter(() => boonIds.length > boons.length);
  return { ...state, boons, pending };
}

export function buyEmberPerk(state: SpireState, id: EmberPerkId) {
  const level = state.emberPerks[id];
  const cost = emberPerks[id].cost(level);
  if (level >= emberPerks[id].max || state.embers < cost) return state;
  return { ...state, embers: state.embers - cost, emberPerks: { ...state.emberPerks, [id]: level + 1 } };
}

export function buyStarPerk(state: SpireState, id: StarPerkId) {
  const level = state.starPerks[id];
  const cost = starPerks[id].cost(level);
  if (level >= starPerks[id].max || state.stars < cost) return state;
  return { ...state, stars: state.stars - cost, starPerks: { ...state.starPerks, [id]: level + 1 } };
}

export function ascend(state: SpireState): SpireState {
  const reward = ascendReward(state);
  if (!reward) return state;
  return spawn({
    ...state, ...freshClimb(), gold: Math.max(10, warChestGold(state.emberPerks.warChest)),
    embers: state.embers + reward, embersEarned: state.embersEarned + reward, ascensions: state.ascensions + 1,
  }, 1);
}

export function transcend(state: SpireState): SpireState {
  const reward = transcendReward(state);
  if (!reward) return state;
  return spawn({
    ...state, ...freshClimb(), gold: 10, embers: 0, embersEarned: 0, ascensions: 0,
    emberPerks: { ...zeroEmberPerks(), quartermaster: state.starPerks.drillmaster },
    stars: state.stars + reward, transcends: state.transcends + 1,
  }, 1);
}
