// Deep Drill: an idle digging game. All rules live here as pure functions so
// the component only renders state and the tests can drive the economy directly.

export const deepDrillSettingsKey = 'sideGameDeepDrill';
export const reboreDepth = 1000;
const awayThresholdSeconds = 10;

export const rigs = [
  { name: 'Hand drill', cost: 10, rate: 0.2 },
  { name: 'Auger', cost: 120, rate: 2 },
  { name: 'Steam bore', cost: 1500, rate: 15 },
  { name: 'Laser cutter', cost: 20000, rate: 120 },
  { name: 'Plasma lance', cost: 300000, rate: 1000 },
] as const;

const rigMilestones = [10, 25, 50, 100];

export const zones = [
  { name: 'Topsoil', from: 0, value: 1 },
  { name: 'Clay', from: 100, value: 1.5 },
  { name: 'Bedrock', from: 1000, value: 2.5 },
  { name: 'Crystal caves', from: 10000, value: 4 },
  { name: 'Magma', from: 100000, value: 7 },
  { name: 'Core', from: 1000000, value: 12 },
] as const;

export const upgrades = {
  bits: { name: 'Sharper bits', effect: 'Digging +25%', cost: 200, growth: 8 },
  sorter: { name: 'Ore sorter', effect: 'Ore value +25%', cost: 500, growth: 8 },
} as const;
export type UpgradeId = keyof typeof upgrades;

export const perks = {
  headStart: { name: 'Head start', effect: 'Start each rebore with more money', max: 5, cost: (level: number) => 3 * (level + 1) },
  nightShift: { name: 'Night shift', effect: 'Dig faster while away', max: 5, cost: (level: number) => 4 * (level + 1) },
  deepStorage: { name: 'Deep storage', effect: 'Dig longer while away', max: 5, cost: (level: number) => 5 * (level + 1) },
  richVeins: { name: 'Rich veins', effect: 'Ore value ×1.5', max: 10, cost: (level: number) => 10 * 2 ** level },
  autoBuy: { name: 'Foreman', effect: 'Buys the cheapest rig for you', max: 1, cost: () => 15 },
} as const;
export type PerkId = keyof typeof perks;

export interface DrillState {
  version: 1;
  money: number;
  depth: number;
  bestDepth: number;
  rigs: number[];
  upgrades: Record<UpgradeId, number>;
  cores: number;
  rebores: number;
  perks: Record<PerkId, number>;
  autoBuyOn: boolean;
  savedAt: number;
}

export interface AwayReport {
  seconds: number;
  depth: number;
  money: number;
}

export function newDrill(now: number): DrillState {
  return {
    version: 1, money: 0, depth: 0, bestDepth: 0, rigs: rigs.map(() => 0),
    upgrades: { bits: 0, sorter: 0 }, cores: 0, rebores: 0,
    perks: { headStart: 0, nightShift: 0, deepStorage: 0, richVeins: 0, autoBuy: 0 },
    autoBuyOn: true, savedAt: now,
  };
}

function count(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Settings come back from disk, so rebuild every field rather than trusting the shape.
export function loadDrill(saved: unknown, now: number): DrillState {
  const fresh = newDrill(now);
  if (!saved || typeof saved !== 'object') return fresh;
  const data = saved as Partial<Record<keyof DrillState, any>>;
  return {
    ...fresh,
    money: count(data.money),
    depth: count(data.depth),
    bestDepth: count(data.bestDepth),
    rigs: fresh.rigs.map((_, i) => Math.floor(count(data.rigs?.[i]))),
    upgrades: { bits: Math.floor(count(data.upgrades?.bits)), sorter: Math.floor(count(data.upgrades?.sorter)) },
    cores: Math.floor(count(data.cores)),
    rebores: Math.floor(count(data.rebores)),
    perks: Object.fromEntries((Object.keys(perks) as PerkId[]).map(id =>
      [id, Math.min(perks[id].max, Math.floor(count(data.perks?.[id])))])) as Record<PerkId, number>,
    autoBuyOn: data.autoBuyOn !== false,
    savedAt: Math.min(now, count(data.savedAt, now)),
  };
}

export function zoneAt(depth: number) {
  return zones.reduce((found, zone) => depth >= zone.from ? zone : found, zones[0]);
}

export function rigCost(id: number, owned: number) {
  return Math.ceil(rigs[id].cost * 1.15 ** owned);
}

export function rigOutput(id: number, owned: number) {
  const bonus = 2 ** rigMilestones.filter(step => owned >= step).length;
  return rigs[id].rate * owned * bonus;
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

export function depthRate(state: DrillState) {
  const base = state.rigs.reduce((sum, owned, id) => sum + rigOutput(id, owned), 0);
  return base * 1.25 ** state.upgrades.bits * coreBonus(state);
}

export function oreValue(state: DrillState, depth = state.depth) {
  return zoneAt(depth).value * (1 + 0.25 * state.upgrades.sorter) * 1.5 ** state.perks.richVeins;
}

export function digPower(state: DrillState) {
  return Math.max(1, depthRate(state) * 0.2);
}

export function offlineCapSeconds(state: DrillState) {
  return (4 + 4 * state.perks.deepStorage) * 3600;
}

export function offlineEfficiency(state: DrillState) {
  return 0.5 + 0.1 * state.perks.nightShift;
}

export function reboreReward(depth: number) {
  return depth < reboreDepth ? 0 : Math.floor(5 * Math.sqrt(depth / reboreDepth));
}

export function headStartMoney(level: number) {
  return level === 0 ? 0 : 100 * 10 ** (level - 1);
}

// Integrates in slices so crossing into a richer zone pays the richer rate.
function dig(state: DrillState, meters: number): DrillState {
  let { depth, money } = state;
  const slices = Math.min(50, Math.max(1, Math.ceil(meters)));
  for (let i = 0; i < slices; i += 1) {
    const step = meters / slices;
    money += step * oreValue(state, depth);
    depth += step;
  }
  return { ...state, depth, money, bestDepth: Math.max(state.bestDepth, depth) };
}

function cheapestRig(state: DrillState) {
  let best = 0;
  for (let id = 1; id < rigs.length; id += 1) {
    if (rigCost(id, state.rigs[id]) < rigCost(best, state.rigs[best])) best = id;
  }
  return best;
}

function autoBuy(state: DrillState) {
  if (!state.perks.autoBuy || !state.autoBuyOn) return state;
  let next = state;
  for (let bought = 0; bought < 20; bought += 1) {
    const id = cheapestRig(next);
    const after = buyRig(next, id);
    if (after === next) break;
    next = after;
  }
  return next;
}

// Moves the clock to `now`. Short gaps run at full speed; longer ones (the panel
// was hidden or the app was closed) count as time away, capped and slowed.
export function advance(state: DrillState, now: number): { state: DrillState; away?: AwayReport } {
  const elapsed = Math.max(0, (now - state.savedAt) / 1000);
  if (elapsed <= awayThresholdSeconds) {
    const next = dig({ ...state, savedAt: now }, depthRate(state) * elapsed);
    return { state: autoBuy(next) };
  }
  const seconds = Math.min(elapsed, offlineCapSeconds(state));
  const next = dig({ ...state, savedAt: now }, depthRate(state) * seconds * offlineEfficiency(state));
  const away = { seconds, depth: next.depth - state.depth, money: next.money - state.money };
  return { state: next, away: away.depth > 0 ? away : undefined };
}

export function digOnce(state: DrillState) {
  return dig(state, digPower(state));
}

export function buyRig(state: DrillState, id: number) {
  const cost = rigCost(id, state.rigs[id]);
  if (state.money < cost) return state;
  return { ...state, money: state.money - cost, rigs: state.rigs.map((owned, i) => i === id ? owned + 1 : owned) };
}

export function buyUpgrade(state: DrillState, id: UpgradeId) {
  const cost = upgradeCost(id, state.upgrades[id]);
  if (state.money < cost) return state;
  return { ...state, money: state.money - cost, upgrades: { ...state.upgrades, [id]: state.upgrades[id] + 1 } };
}

export function buyPerk(state: DrillState, id: PerkId) {
  const level = state.perks[id];
  const cost = perks[id].cost(level);
  if (level >= perks[id].max || state.cores < cost) return state;
  return { ...state, cores: state.cores - cost, perks: { ...state.perks, [id]: level + 1 } };
}

export function rebore(state: DrillState): DrillState {
  const reward = reboreReward(state.depth);
  if (!reward) return state;
  return {
    ...state,
    money: headStartMoney(state.perks.headStart),
    depth: 0,
    rigs: state.rigs.map(() => 0),
    upgrades: { bits: 0, sorter: 0 },
    cores: state.cores + reward,
    rebores: state.rebores + 1,
  };
}

const suffixes = ['', 'K', 'M', 'B', 'T', 'Qa', 'Qi'];

export function formatAmount(value: number) {
  if (value < 1000) return value < 10 && value % 1 ? value.toFixed(1) : Math.floor(value).toString();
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
