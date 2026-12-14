// Deep Drill: an idle digging game. All rules live here as pure functions so
// the component only renders state and the tests can drive the economy directly.
//
// Rigs produce digging power. Power always earns money (ore value depends on the
// zone), but rock gets exponentially harder with depth, so depth grows slowly and
// the game lasts. Three layers of progress: upgrades, Rebore (Cores, per planet)
// and New Planet (Star Shards, forever). Artifacts found at record depths are
// never lost.

export const deepDrillSettingsKey = 'sideGameDeepDrill';
export const reboreDepth = 1000;
export const planetDepth = 5000;
const awayThresholdSeconds = 10;
/** `pace` scales all income; the game is tuned for a visit every six hours. */
export const tuning = { step: 100, base: 2, pace: 0.1 };
const planetHardness = 8;
const hardnessLog = () => Math.log(tuning.base) / tuning.step;

export const rigs = [
  { name: 'Hand drill', cost: 10, rate: 0.2 },
  { name: 'Auger', cost: 120, rate: 2 },
  { name: 'Steam bore', cost: 1500, rate: 15 },
  { name: 'Laser cutter', cost: 20000, rate: 120 },
  { name: 'Plasma lance', cost: 300000, rate: 1000 },
  { name: 'Gravity well', cost: 5e6, rate: 9000 },
] as const;

const rigMilestones = [10, 25, 50, 100, 200];

export const zones = [
  { name: 'Topsoil', from: 0, value: 1 },
  { name: 'Clay', from: 100, value: 1.5 },
  { name: 'Bedrock', from: 500, value: 2.5 },
  { name: 'Crystal caves', from: 1500, value: 4 },
  { name: 'Magma', from: 3000, value: 7 },
  { name: 'Core', from: 5000, value: 12 },
  { name: 'Abyss', from: 8000, value: 20 },
] as const;

export const planets = [
  { name: 'Terra', rule: 'Plain rock, no surprises.' },
  { name: 'Frost', rule: 'Power grows the longer you go without buying, up to ×3 after 10 minutes.' },
  { name: 'Cinder', rule: 'Overdrive gives ×5 instead of ×3 but heats twice as fast.' },
  { name: 'Prism', rule: 'Each rig type with 10 or more owned multiplies power by ×1.3.' },
  { name: 'Hollow', rule: 'Power swings between ×0.25 and ×3 every minute. Overdrive at the peak.' },
] as const;

export const artifacts = [
  { name: 'Fossil shell', depth: 300, effect: 'Ore value +20%' },
  { name: 'Old lantern', depth: 800, effect: 'Power +20%' },
  { name: "Miner's compass", depth: 1500, effect: 'Away speed +10%' },
  { name: 'Hollow geode', depth: 2500, effect: '+2 Cores per rebore' },
  { name: 'Ancient gear', depth: 4000, effect: 'Rigs cost 10% less' },
  { name: 'Heart stone', depth: 6000, effect: 'Overdrive heats 25% slower' },
  { name: 'Star map', depth: 9000, effect: '+2 Star Shards per new planet' },
  { name: 'Core crown', depth: 13000, effect: 'Power ×2' },
] as const;
type ArtifactName = typeof artifacts[number]['name'];

export const upgrades = {
  bits: { name: 'Sharper bits', effect: 'Power +25%', cost: 200, growth: 8 },
  sorter: { name: 'Ore sorter', effect: 'Ore value +25%', cost: 500, growth: 8 },
} as const;
export type UpgradeId = keyof typeof upgrades;

export const perks = {
  headStart: { name: 'Head start', effect: 'Start each rebore with more money', max: 5, cost: (level: number) => 3 * (level + 1) },
  nightShift: { name: 'Night shift', effect: 'Dig faster while away', max: 5, cost: (level: number) => 4 * (level + 1) },
  deepStorage: { name: 'Deep storage', effect: 'Dig longer while away', max: 5, cost: (level: number) => 5 * (level + 1) },
  richVeins: { name: 'Rich veins', effect: 'Ore value ×1.5', max: 10, cost: (level: number) => 10 * 2 ** level },
  coolant: { name: 'Coolant', effect: 'Overdrive heats 15% slower', max: 3, cost: (level: number) => 6 * (level + 1) },
  autoBuy: { name: 'Foreman', effect: 'Buys the cheapest rig for you', max: 1, cost: () => 15 },
} as const;
export type PerkId = keyof typeof perks;

export const relics = {
  drillHeads: { name: 'Drill heads', effect: 'Power ×2', max: 10, cost: (level: number) => 2 ** level },
  oreBarons: { name: 'Ore barons', effect: 'Ore value ×2', max: 10, cost: (level: number) => 2 ** level },
  coreVault: { name: 'Core vault', effect: 'Start each planet with 5 more Cores', max: 5, cost: (level: number) => 3 * (level + 1) },
  deepCharts: { name: 'Deep charts', effect: 'Rebores give 25% more Cores', max: 8, cost: (level: number) => 2 + level },
  foremanBadge: { name: 'Foreman badge', effect: 'Every planet starts with the Foreman', max: 1, cost: () => 3 },
} as const;
export type RelicId = keyof typeof relics;

export interface DrillState {
  version: 2;
  money: number;
  depth: number;
  /** Deepest point on the current planet. */
  bestDepth: number;
  /** Deepest point ever, on any planet. Unlocks artifacts. */
  record: number;
  rigs: number[];
  upgrades: Record<UpgradeId, number>;
  cores: number;
  rebores: number;
  perks: Record<PerkId, number>;
  autoBuyOn: boolean;
  heat: number;
  overdrive: boolean;
  overheated: boolean;
  /** Seconds since the last purchase (Frost). */
  calm: number;
  /** Running seconds, for the Hollow power cycle. */
  clock: number;
  planet: number;
  shards: number;
  relics: Record<RelicId, number>;
  savedAt: number;
}

export interface AwayReport {
  seconds: number;
  depth: number;
  money: number;
}

const zeroPerks = (): Record<PerkId, number> =>
  ({ headStart: 0, nightShift: 0, deepStorage: 0, richVeins: 0, coolant: 0, autoBuy: 0 });

export function newDrill(now: number): DrillState {
  return {
    version: 2, money: 0, depth: 0, bestDepth: 0, record: 0, rigs: rigs.map(() => 0),
    upgrades: { bits: 0, sorter: 0 }, cores: 0, rebores: 0, perks: zeroPerks(), autoBuyOn: true,
    heat: 0, overdrive: false, overheated: false, calm: 0, clock: 0,
    planet: 0, shards: 0, relics: { drillHeads: 0, oreBarons: 0, coreVault: 0, deepCharts: 0, foremanBadge: 0 },
    savedAt: now,
  };
}

function count(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function levels<K extends string>(defs: Record<K, { max: number }>, saved: any) {
  return Object.fromEntries((Object.keys(defs) as K[]).map(id =>
    [id, Math.min(defs[id].max, Math.floor(count(saved?.[id])))])) as Record<K, number>;
}

// Settings come back from disk, so rebuild every field rather than trusting the shape.
export function loadDrill(saved: unknown, now: number): DrillState {
  const fresh = newDrill(now);
  if (!saved || typeof saved !== 'object') return fresh;
  const data = saved as Partial<Record<keyof DrillState, any>>;
  const bestDepth = count(data.bestDepth);
  const heat = Math.min(100, count(data.heat));
  return {
    ...fresh,
    money: count(data.money),
    depth: count(data.depth),
    bestDepth,
    record: Math.max(bestDepth, count(data.record)),
    rigs: fresh.rigs.map((_, i) => Math.floor(count(data.rigs?.[i]))),
    upgrades: { bits: Math.floor(count(data.upgrades?.bits)), sorter: Math.floor(count(data.upgrades?.sorter)) },
    cores: Math.floor(count(data.cores)),
    rebores: Math.floor(count(data.rebores)),
    perks: levels(perks, data.perks),
    autoBuyOn: data.autoBuyOn !== false,
    heat,
    overdrive: data.overdrive === true && data.overheated !== true,
    overheated: data.overheated === true && heat > 0,
    calm: count(data.calm),
    clock: count(data.clock),
    planet: Math.floor(count(data.planet)),
    shards: Math.floor(count(data.shards)),
    relics: levels(relics, data.relics),
    savedAt: Math.min(now, count(data.savedAt, now)),
  };
}

export function planetName(planet: number) {
  const lap = Math.floor(planet / planets.length);
  return planets[planet % planets.length].name + (lap ? ` ${lap + 1}` : '');
}

export function planetRule(planet: number) {
  return planets[planet % planets.length].rule;
}

function rule(state: DrillState) {
  return planets[state.planet % planets.length].name;
}

export function zoneAt(depth: number) {
  return zones.reduce((found, zone) => depth >= zone.from ? zone : found, zones[0]);
}

export function foundArtifacts(state: Pick<DrillState, 'record'>) {
  return artifacts.filter(artifact => state.record >= artifact.depth).length;
}

function has(state: Pick<DrillState, 'record'>, name: ArtifactName) {
  return foundArtifacts(state) > artifacts.findIndex(artifact => artifact.name === name);
}

export function rigCost(id: number, owned: number, state?: DrillState) {
  const discount = state && has(state, 'Ancient gear') ? 0.9 : 1;
  return Math.ceil(rigs[id].cost * 1.15 ** owned * discount);
}

export function rigOutput(id: number, owned: number) {
  return rigs[id].rate * owned * 2 ** rigMilestones.filter(step => owned >= step).length;
}

export function nextMilestone(owned: number) {
  return rigMilestones.find(step => owned < step);
}

export function upgradeCost(id: UpgradeId, level: number) {
  return upgrades[id].cost * upgrades[id].growth ** level;
}

export function coreBonus(state: DrillState) {
  return 1 + 0.05 * state.cores;
}

/** Multiplier from the current planet's rule, before Overdrive. */
export function planetBonus(state: DrillState, away = false) {
  switch (rule(state)) {
    case 'Frost': return 1 + 2 * Math.min(1, state.calm / 600);
    case 'Prism': return 1.3 ** state.rigs.filter(owned => owned >= 10).length;
    case 'Hollow': return away ? 1.625 : 1.625 + 1.375 * Math.sin(2 * Math.PI * state.clock / 60);
    default: return 1;
  }
}

export function overdriveBonus(state: DrillState) {
  if (state.overheated) return 0.25;
  if (!state.overdrive) return 1;
  return rule(state) === 'Cinder' ? 5 : 3;
}

/** Digging power before the planet rule and Overdrive. */
export function basePower(state: DrillState) {
  const rigPower = state.rigs.reduce((sum, owned, id) => sum + rigOutput(id, owned), 0);
  return rigPower * 1.25 ** state.upgrades.bits * coreBonus(state) * 2 ** state.relics.drillHeads
    * (has(state, 'Old lantern') ? 1.2 : 1) * (has(state, 'Core crown') ? 2 : 1);
}

export function power(state: DrillState, away = false) {
  return basePower(state) * planetBonus(state, away) * (away ? 1 : overdriveBonus(state));
}

export function hardness(depth: number, planetIndex: number) {
  return planetHardness ** planetIndex * Math.exp(hardnessLog() * depth);
}

export function depthRate(state: DrillState) {
  return power(state) / hardness(state.depth, state.planet);
}

export function oreValue(state: DrillState, depth = state.depth) {
  return tuning.pace * zoneAt(depth).value * (1 + 0.25 * state.upgrades.sorter) * 1.5 ** state.perks.richVeins
    * 2 ** state.relics.oreBarons * (has(state, 'Fossil shell') ? 1.2 : 1);
}

export function incomeRate(state: DrillState) {
  return power(state) * oreValue(state);
}

/** Work done by one press of Dig. */
export function digWork(state: DrillState) {
  return Math.max(1, power(state) * 0.2);
}

export function offlineCapSeconds(state: DrillState) {
  return (8 + 4 * state.perks.deepStorage) * 3600;
}

export function offlineEfficiency(state: DrillState) {
  return 0.5 + 0.1 * state.perks.nightShift + (has(state, "Miner's compass") ? 0.1 : 0);
}

export function heatRate(state: DrillState) {
  return 10 * (rule(state) === 'Cinder' ? 2 : 1) * (1 - 0.15 * state.perks.coolant)
    * (has(state, 'Heart stone') ? 0.75 : 1);
}

export function reboreReward(state: Pick<DrillState, 'depth' | 'relics' | 'record'>) {
  if (state.depth < reboreDepth) return 0;
  const geode = has(state, 'Hollow geode') ? 2 : 0;
  return Math.floor(5 * 1.5 ** ((state.depth - reboreDepth) / 250) * (1 + 0.25 * state.relics.deepCharts)) + geode;
}

export function planetReward(state: Pick<DrillState, 'bestDepth' | 'planet' | 'record'>) {
  if (state.bestDepth < planetDepth) return 0;
  const starMap = has(state, 'Star map') ? 2 : 0;
  return Math.floor(3 * (state.bestDepth / planetDepth) ** 2 * (1 + 0.5 * state.planet)) + starMap;
}

export function headStartMoney(level: number) {
  return level === 0 ? 0 : 100 * 10 ** (level - 1);
}

// Spends `work` (power × seconds) on rock that hardens exponentially with depth.
// Depth has a closed form; money is paid in slices so crossing into a richer zone
// pays the richer rate.
function dig(state: DrillState, work: number): DrillState {
  if (work <= 0) return state;
  const h0 = planetHardness ** state.planet;
  const slices = 20;
  let { depth, money } = state;
  for (let i = 0; i < slices; i += 1) {
    const part = work / slices;
    money += part * oreValue(state, depth);
    depth = Math.log(Math.exp(hardnessLog() * depth) + hardnessLog() * part / h0) / hardnessLog();
  }
  const bestDepth = Math.max(state.bestDepth, depth);
  return { ...state, depth, money, bestDepth, record: Math.max(state.record, bestDepth) };
}

function cheapestRig(state: DrillState) {
  let best = 0;
  for (let id = 1; id < rigs.length; id += 1) {
    if (rigCost(id, state.rigs[id], state) < rigCost(best, state.rigs[best], state)) best = id;
  }
  return best;
}

function autoBuy(state: DrillState) {
  if (!state.perks.autoBuy || !state.autoBuyOn) return state;
  let next = state;
  for (let bought = 0; bought < 20; bought += 1) {
    const after = buyRig(next, cheapestRig(next));
    if (after === next) break;
    next = after;
  }
  return next;
}

function cool(state: DrillState, seconds: number): DrillState {
  if (state.overheated) {
    const heat = state.heat - 8 * seconds;
    return heat > 0 ? { ...state, heat } : { ...state, heat: 0, overheated: false };
  }
  if (state.overdrive) {
    const heat = state.heat + heatRate(state) * seconds;
    return heat < 100 ? { ...state, heat } : { ...state, heat: 100, overheated: true, overdrive: false };
  }
  return { ...state, heat: Math.max(0, state.heat - 8 * seconds) };
}

// Moves the clock to `now`. Short gaps run at full speed; longer ones (the panel
// was hidden or the app was closed) count as time away, capped and slowed.
export function advance(state: DrillState, now: number): { state: DrillState; away?: AwayReport } {
  const elapsed = Math.max(0, (now - state.savedAt) / 1000);
  if (elapsed <= awayThresholdSeconds) {
    const dug = dig(state, power(state) * elapsed);
    const next = cool({ ...dug, savedAt: now, calm: state.calm + elapsed, clock: state.clock + elapsed }, elapsed);
    return { state: autoBuy(next) };
  }
  const seconds = Math.min(elapsed, offlineCapSeconds(state));
  const resting = { ...state, overdrive: false, overheated: false, heat: 0, calm: state.calm + seconds };
  const dug = dig(resting, power(resting, true) * seconds * offlineEfficiency(state));
  const next = { ...dug, savedAt: now, clock: state.clock + seconds };
  const away = { seconds, depth: next.depth - state.depth, money: next.money - state.money };
  return { state: next, away: away.money > 0 ? away : undefined };
}

/** Hand digging pays full price; only the idle rigs are slowed by `tuning.pace`. */
export function digOnce(state: DrillState) {
  const dug = dig(state, digWork(state));
  // Round away the float error the division leaves, so $10 buys a $10 rig.
  const earned = Math.round((dug.money - state.money) / tuning.pace * 1e6) / 1e6;
  return { ...dug, money: state.money + earned };
}

/** Money one press of Dig earns at the current depth. */
export function digValue(state: DrillState) {
  return digWork(state) * oreValue(state) / tuning.pace;
}

export function toggleOverdrive(state: DrillState): DrillState {
  if (state.overheated) return state;
  return { ...state, overdrive: !state.overdrive };
}

export function buyRig(state: DrillState, id: number) {
  const cost = rigCost(id, state.rigs[id], state);
  if (state.money < cost) return state;
  return { ...state, money: state.money - cost, calm: 0, rigs: state.rigs.map((owned, i) => i === id ? owned + 1 : owned) };
}

export function buyUpgrade(state: DrillState, id: UpgradeId) {
  const cost = upgradeCost(id, state.upgrades[id]);
  if (state.money < cost) return state;
  return { ...state, money: state.money - cost, calm: 0, upgrades: { ...state.upgrades, [id]: state.upgrades[id] + 1 } };
}

export function buyPerk(state: DrillState, id: PerkId) {
  const level = state.perks[id];
  const cost = perks[id].cost(level);
  if (level >= perks[id].max || state.cores < cost) return state;
  return { ...state, cores: state.cores - cost, perks: { ...state.perks, [id]: level + 1 } };
}

export function buyRelic(state: DrillState, id: RelicId) {
  const level = state.relics[id];
  const cost = relics[id].cost(level);
  if (level >= relics[id].max || state.shards < cost) return state;
  return { ...state, shards: state.shards - cost, relics: { ...state.relics, [id]: level + 1 } };
}

function freshRun() {
  return { depth: 0, rigs: rigs.map(() => 0), upgrades: { bits: 0, sorter: 0 }, heat: 0, overdrive: false, overheated: false, calm: 0 };
}

export function rebore(state: DrillState): DrillState {
  const reward = reboreReward(state);
  if (!reward) return state;
  return {
    ...state, ...freshRun(),
    money: Math.max(10, headStartMoney(state.perks.headStart)),
    cores: state.cores + reward,
    rebores: state.rebores + 1,
  };
}

export function newPlanet(state: DrillState): DrillState {
  const reward = planetReward(state);
  if (!reward) return state;
  return {
    ...state, ...freshRun(),
    money: 10, bestDepth: 0,
    cores: 5 * state.relics.coreVault, rebores: 0,
    perks: { ...zeroPerks(), autoBuy: state.relics.foremanBadge },
    planet: state.planet + 1,
    shards: state.shards + reward,
  };
}

const suffixes = ['', 'K', 'M', 'B', 'T', 'Qa', 'Qi', 'Sx', 'Sp', 'Oc', 'No', 'Dc'];

export function formatAmount(value: number) {
  if (value < 10) return Number(value.toPrecision(2)).toString();
  if (value < 1000) return Math.floor(value).toString();
  const tier = Math.floor(Math.log10(value) / 3);
  if (tier >= suffixes.length) return value.toExponential(2).replace('+', '');
  const scaled = value / 1000 ** tier;
  return `${scaled.toFixed(scaled < 10 ? 2 : scaled < 100 ? 1 : 0)}${suffixes[tier]}`;
}

export function formatDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  if (hours) return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  return minutes ? `${minutes} min` : `${Math.floor(seconds)} s`;
}
