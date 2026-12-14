// Little Automaton: an idle programming game. The player writes a short loop of
// instruction tiles and a robot runs it on a garden grid. All rules are pure
// functions so the component only renders state and the tests can drive them.
// Soil wears out when the same crop is harvested from a cell twice in a row, so
// good programs rotate crops or compost. Selling the farm trades everything for
// Blueprints, which buy lasting perks.

export const littleAutomatonSettingsKey = 'sideGameLittleAutomaton';
const awayThresholdSeconds = 10;
const awayCapSeconds = 8 * 3600;
const awayEfficiency = 0.5;
const maxStepsPerRun = 300000;
/** Coins earned on one farm before it can be sold. */
export const sellFarmCoins = 1e6;
/** `pace` scales all crop prices; the game is tuned for a visit every six hours. */
export const tuning = { pace: 0.5 };
const soilRegenPerSecond = 0.005;
const rotationBonus = 0.1;

export const crops = {
  // `wear` is the soil a repeat harvest of the same crop takes from its cell.
  radish: { name: 'Radish', grow: 5, value: 1, wear: 0.02 },
  carrot: { name: 'Carrot', grow: 12, value: 4, wear: 0.08 },
  pumpkin: { name: 'Pumpkin', grow: 30, value: 15, wear: 0.15 },
  sunflower: { name: 'Sunflower', grow: 90, value: 60, wear: 0.25 },
} as const;
export type CropId = keyof typeof crops;

export const instructions = {
  harvest: { label: 'Harvest', price: 0 },
  plantRadish: { label: 'Plant radish', price: 0 },
  next: { label: 'Next cell', price: 0 },
  water: { label: 'Water', price: 60 },
  plantCarrot: { label: 'Plant carrot', price: 100 },
  compost: { label: 'Compost', price: 300 },
  plantPumpkin: { label: 'Plant pumpkin', price: 600 },
  plantSunflower: { label: 'Plant sunflower', price: 5000 },
} as const;
export type InstructionId = keyof typeof instructions;
const instructionIds = Object.keys(instructions) as InstructionId[];
const starterInstructions = instructionIds.filter(id => instructions[id].price === 0);

export const instructionHelp: Record<InstructionId, string> = {
  harvest: 'Pick the crop here if it is ripe and sell it. Poor soil sells for less.',
  plantRadish: 'Plant a radish if the cell is empty.',
  next: 'Move to the next cell, row by row, back to the start after the last.',
  water: 'Halve the growing time left on this crop.',
  plantCarrot: 'Plant a carrot if the cell is empty.',
  compost: 'Restore this cell\'s soil to full.',
  plantPumpkin: 'Plant a pumpkin if the cell is empty.',
  plantSunflower: 'Plant a sunflower if the cell is empty.',
};

const plants: Partial<Record<InstructionId, CropId>> = {
  plantRadish: 'radish', plantCarrot: 'carrot', plantPumpkin: 'pumpkin', plantSunflower: 'sunflower',
};

export const upgrades = {
  speed: { name: 'Faster motor', max: 10, cost: (level: number) => 40 * 2.6 ** level },
  memory: { name: 'More memory', max: 8, cost: (level: number) => 50 * 3.5 ** level },
  land: { name: 'Bigger garden', max: 5, cost: (level: number) => 300 * 6 ** level },
} as const;
export type UpgradeId = keyof typeof upgrades;

export const blueprintPerks = {
  goldenSeeds: { name: 'Golden seeds', effect: 'Crops sell for 25% more', max: 10, cost: (level: number) => level + 1 },
  overclock: { name: 'Overclock', effect: 'The robot runs 25% faster', max: 6, cost: (level: number) => 2 * (level + 1) },
  sprinklers: { name: 'Sprinklers', effect: 'Crops grow 15% faster', max: 4, cost: (level: number) => 2 * (level + 1) },
  richSoil: { name: 'Rich soil', effect: 'Worn soil never drops below a higher floor', max: 2, cost: (level: number) => 3 * (level + 1) },
  toolkit: { name: 'Toolkit', effect: 'Keep unlocked tiles and the program when you sell', max: 1, cost: () => 3 },
} as const;
export type BlueprintPerkId = keyof typeof blueprintPerks;
const zeroPerks = (): Record<BlueprintPerkId, number> => ({ goldenSeeds: 0, overclock: 0, sprinklers: 0, richSoil: 0, toolkit: 0 });

export interface Cell {
  crop: CropId | null;
  /** Seconds until ripe; 0 means ripe. */
  grow: number;
  /** Soil quality from the rich-soil floor up to 1; harvests sell for this share. */
  soil: number;
  /** The crop last harvested here, for rotation. */
  last: CropId | null;
}

export interface AutomatonState {
  version: 2;
  coins: number;
  /** Coins earned on this farm, toward selling it. */
  earned: number;
  blueprints: number;
  farmsSold: number;
  perks: Record<BlueprintPerkId, number>;
  harvested: number;
  program: InstructionId[];
  pc: number;
  robot: number;
  cells: Cell[];
  /** Fraction of the next step already elapsed. */
  progress: number;
  unlocked: InstructionId[];
  levels: Record<UpgradeId, number>;
  savedAt: number;
}

export interface AutomatonAwayReport {
  seconds: number;
  coins: number;
}

export function gridSize(state: Pick<AutomatonState, 'levels'>) {
  return 3 + state.levels.land;
}

export function stepsPerSecond(state: Pick<AutomatonState, 'levels' | 'perks'>) {
  return 1.5 ** state.levels.speed * 1.25 ** state.perks.overclock;
}

function growRate(state: Pick<AutomatonState, 'perks'>) {
  return 1 + 0.15 * state.perks.sprinklers;
}

export function soilFloor(state: Pick<AutomatonState, 'perks'>) {
  return 0.2 + 0.2 * state.perks.richSoil;
}

/** Price multiplier: Golden seeds plus 5% per unspent Blueprint. */
export function priceBonus(state: Pick<AutomatonState, 'perks' | 'blueprints'>) {
  return tuning.pace * (1 + 0.25 * state.perks.goldenSeeds) * (1 + 0.05 * state.blueprints);
}

export function programSlots(state: Pick<AutomatonState, 'levels'>) {
  return 4 + 2 * state.levels.memory;
}

function emptyCells(size: number): Cell[] {
  return Array.from({ length: size * size }, (): Cell => ({ crop: null, grow: 0, soil: 1, last: null }));
}

export function newAutomaton(now: number): AutomatonState {
  return {
    version: 2, coins: 0, earned: 0, blueprints: 0, farmsSold: 0, perks: zeroPerks(),
    harvested: 0, program: [], pc: 0, robot: 0, cells: emptyCells(3), progress: 0,
    unlocked: [...starterInstructions], levels: { speed: 0, memory: 0, land: 0 }, savedAt: now,
  };
}

function count(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function isInstruction(value: unknown): value is InstructionId {
  return typeof value === 'string' && value in instructions;
}

// Settings come back from disk, so rebuild every field rather than trusting the shape.
export function loadAutomaton(saved: unknown, now: number): AutomatonState {
  const fresh = newAutomaton(now);
  if (!saved || typeof saved !== 'object') return fresh;
  const data = saved as Partial<Record<keyof AutomatonState, any>>;
  const levels = Object.fromEntries((Object.keys(upgrades) as UpgradeId[]).map(id =>
    [id, Math.min(upgrades[id].max, Math.floor(count(data.levels?.[id])))])) as Record<UpgradeId, number>;
  const size = gridSize({ levels });
  // Older saves used four move tiles and two If tiles; moves become Next cell and the Ifs go.
  const legacy = (id: unknown) => id === 'right' || id === 'down' || id === 'left' || id === 'up' ? 'next' : id;
  const unlocked = Array.isArray(data.unlocked) ? data.unlocked.map(legacy).filter(isInstruction) : [];
  const program = Array.isArray(data.program) ? data.program.map(legacy).filter(isInstruction) : [];
  const perks = Object.fromEntries((Object.keys(blueprintPerks) as BlueprintPerkId[]).map(id =>
    [id, Math.min(blueprintPerks[id].max, Math.floor(count(data.perks?.[id])))])) as Record<BlueprintPerkId, number>;
  const isCrop = (value: unknown): value is CropId => typeof value === 'string' && value in crops;
  const cells = emptyCells(size).map((cell, i) => {
    const old = data.cells?.[i];
    if (!old || typeof old !== 'object') return cell;
    const soil = Math.min(1, Math.max(soilFloor({ perks }), count(old.soil, 1)));
    const last = isCrop(old.last) ? old.last : null;
    const crop: unknown = old.crop;
    return isCrop(crop)
      ? { crop, grow: Math.min(crops[crop].grow, count(old.grow)), soil, last }
      : { ...cell, soil, last };
  });
  return {
    ...fresh,
    coins: count(data.coins),
    earned: count(data.earned),
    blueprints: Math.floor(count(data.blueprints)),
    farmsSold: Math.floor(count(data.farmsSold)),
    perks,
    harvested: Math.floor(count(data.harvested)),
    program: program.slice(0, programSlots({ levels })),
    pc: 0,
    robot: Math.min(cells.length - 1, Math.floor(count(data.robot))),
    cells,
    unlocked: [...new Set([...starterInstructions, ...unlocked])],
    levels,
    savedAt: Math.min(now, count(data.savedAt, now)),
  };
}

function grow(cells: Cell[], seconds: number, rate: number) {
  if (seconds <= 0) return cells;
  return cells.map(cell => {
    const soil = Math.min(1, cell.soil + soilRegenPerSecond * seconds);
    const growLeft = cell.crop && cell.grow > 0 ? Math.max(0, cell.grow - seconds * rate) : cell.grow;
    return soil === cell.soil && growLeft === cell.grow ? cell : { ...cell, soil, grow: growLeft };
  });
}

/** Runs one instruction. Mutates the working copies passed in by `run`. */
function step(state: AutomatonState): AutomatonState {
  const op = state.program[state.pc];
  const cell = state.cells[state.robot];
  let { robot, coins, earned, harvested, cells } = state;
  const next = state.pc + 1;
  const setCell = (value: Cell) => {
    cells = cells.map((c, i) => i === robot ? value : c);
  };

  if (op === 'next') robot = (robot + 1) % cells.length;
  else if (op === 'harvest' && cell.crop && cell.grow === 0) {
    const value = crops[cell.crop].value * cell.soil * priceBonus(state);
    coins += value;
    earned += value;
    harvested += 1;
    // The same crop twice in a row wears the soil; a different one rests it a little.
    const soil = cell.last === cell.crop
      ? Math.max(soilFloor(state), cell.soil - crops[cell.crop].wear)
      : Math.min(1, cell.soil + rotationBonus);
    setCell({ crop: null, grow: 0, soil, last: cell.crop });
  } else if (op === 'compost') setCell({ ...cell, soil: 1 });
  else if (op === 'water' && cell.crop && cell.grow > 0) setCell({ ...cell, grow: cell.grow / 2 });
  else if (plants[op] && !cell.crop) {
    const crop = plants[op]!;
    setCell({ ...cell, crop, grow: crops[crop].grow });
  }
  return { ...state, robot, coins, earned, harvested, cells, pc: next % state.program.length };
}

/** Runs the farm for `seconds`: crops grow continuously and the robot steps at its speed. */
export function run(state: AutomatonState, seconds: number): AutomatonState {
  const rate = growRate(state);
  if (!state.program.length) return { ...state, cells: grow(state.cells, seconds, rate), progress: 0 };
  const speed = stepsPerSecond(state);
  let next = state;
  let left = seconds;
  for (let steps = 0; steps < maxStepsPerRun; steps += 1) {
    const untilStep = (1 - next.progress) / speed;
    if (untilStep > left) {
      return { ...next, cells: grow(next.cells, left, rate), progress: next.progress + left * speed };
    }
    left -= untilStep;
    next = step({ ...next, cells: grow(next.cells, untilStep, rate), progress: 0 });
  }
  return { ...next, cells: grow(next.cells, left, rate) };
}

/**
 * Coins per second the current program settles into. Runs it on an empty
 * garden for ten minutes and averages the last five, so slow starts, fresh
 * soil and one-off harvests do not inflate the figure.
 */
export function programRate(state: AutomatonState) {
  if (!state.program.length) return 0;
  const start = { ...state, coins: 0, pc: 0, robot: 0, progress: 0, cells: emptyCells(gridSize(state)) };
  const warm = run(start, 300);
  const end = run(warm, 300);
  return (end.coins - warm.coins) / 300;
}

// Moves the clock to `now`. Short gaps run the program; longer ones (the panel
// was hidden or the app was closed) pay half the program's steady rate, capped.
export function advance(state: AutomatonState, now: number): { state: AutomatonState; away?: AutomatonAwayReport } {
  const elapsed = Math.max(0, (now - state.savedAt) / 1000);
  if (elapsed <= awayThresholdSeconds) return { state: run({ ...state, savedAt: now }, elapsed) };
  const seconds = Math.min(elapsed, awayCapSeconds);
  const coins = Math.floor(programRate(state) * seconds * awayEfficiency);
  const next = {
    ...state, coins: state.coins + coins, earned: state.earned + coins,
    cells: grow(state.cells, seconds, growRate(state)), savedAt: now,
  };
  return { state: next, away: coins ? { seconds, coins } : undefined };
}

/** Adds a tile at `at` (the end by default) if there is a free slot. */
export function addInstruction(state: AutomatonState, id: InstructionId, at = state.program.length): AutomatonState {
  if (!state.unlocked.includes(id) || state.program.length >= programSlots(state)) return state;
  const program = [...state.program];
  program.splice(Math.max(0, Math.min(program.length, at)), 0, id);
  return { ...state, program, pc: 0, progress: 0 };
}

export function removeInstruction(state: AutomatonState, index: number): AutomatonState {
  return { ...state, program: state.program.filter((_, i) => i !== index), pc: 0, progress: 0 };
}

export function clearProgram(state: AutomatonState): AutomatonState {
  return { ...state, program: [], pc: 0, progress: 0 };
}

export function unlockInstruction(state: AutomatonState, id: InstructionId): AutomatonState {
  const price = instructions[id].price;
  if (state.unlocked.includes(id) || state.coins < price) return state;
  return { ...state, coins: state.coins - price, unlocked: [...state.unlocked, id] };
}

export function buyUpgrade(state: AutomatonState, id: UpgradeId): AutomatonState {
  const level = state.levels[id];
  const cost = upgrades[id].cost(level);
  if (level >= upgrades[id].max || state.coins < cost) return state;
  const levels = { ...state.levels, [id]: level + 1 };
  if (id !== 'land') return { ...state, coins: state.coins - cost, levels };
  // A bigger garden keeps every planted cell in the same row and column.
  const oldSize = gridSize(state);
  const size = oldSize + 1;
  const cells = emptyCells(size).map((cell, i) => {
    const x = i % size;
    const y = Math.floor(i / size);
    return x < oldSize && y < oldSize ? state.cells[y * oldSize + x] : cell;
  });
  const robot = Math.floor(state.robot / oldSize) * size + state.robot % oldSize;
  return { ...state, coins: state.coins - cost, levels, cells, robot };
}

/** Blueprints for selling this farm: the square root of what it earned, in steps of `sellFarmCoins`. */
export function sellFarmReward(state: AutomatonState) {
  if (state.earned < sellFarmCoins) return 0;
  return Math.floor(3 * Math.sqrt(state.earned / sellFarmCoins));
}

/** Starts a new farm. Toolkit keeps unlocked tiles and the program. */
export function sellFarm(state: AutomatonState): AutomatonState {
  const reward = sellFarmReward(state);
  if (!reward) return state;
  const fresh = newAutomaton(state.savedAt);
  const keep = state.perks.toolkit > 0;
  return {
    ...fresh,
    blueprints: state.blueprints + reward,
    farmsSold: state.farmsSold + 1,
    perks: state.perks,
    unlocked: keep ? state.unlocked : fresh.unlocked,
    program: keep ? state.program.slice(0, programSlots(fresh)) : [],
  };
}

export function buyBlueprintPerk(state: AutomatonState, id: BlueprintPerkId): AutomatonState {
  const level = state.perks[id];
  const cost = blueprintPerks[id].cost(level);
  if (level >= blueprintPerks[id].max || state.blueprints < cost) return state;
  return { ...state, blueprints: state.blueprints - cost, perks: { ...state.perks, [id]: level + 1 } };
}

/**
 * The best simple program the player can run with the tiles and memory they own:
 * harvest, plant, maybe compost or water, then step to the next cell. Tries one
 * crop or two in rotation and keeps the one that earns most.
 */
export function bestProgram(state: AutomatonState): InstructionId[] {
  const slots = programSlots(state);
  const owned = (Object.keys(plants) as InstructionId[]).filter(id => state.unlocked.includes(id));
  const top = owned.slice(-2);
  const extras: InstructionId[][] = [[]];
  if (state.unlocked.includes('compost')) extras.push(['compost']);
  if (state.unlocked.includes('water')) extras.push(['water']);
  let best: InstructionId[] = [];
  let bestRate = -1;
  for (const extra of extras) {
    for (const first of top) {
      for (const second of top) {
        const visit = (plant: InstructionId): InstructionId[] => ['harvest', ...extra.filter(id => id === 'compost'), plant, ...extra.filter(id => id === 'water'), 'next'];
        const program = first === second ? visit(first) : [...visit(first), ...visit(second)];
        if (program.length > slots) continue;
        const rate = programRate({ ...state, program });
        if (rate > bestRate) {
          bestRate = rate;
          best = program;
        }
      }
    }
  }
  return best;
}

export function setProgram(state: AutomatonState, program: InstructionId[]): AutomatonState {
  const allowed = program.filter(id => state.unlocked.includes(id)).slice(0, programSlots(state));
  return { ...state, program: allowed, pc: 0, progress: 0 };
}

/** Moves the tile at `from` to sit at `to` in the program. */
export function moveInstruction(state: AutomatonState, from: number, to: number): AutomatonState {
  if (from === to || from < 0 || from >= state.program.length) return state;
  const program = [...state.program];
  const [tile] = program.splice(from, 1);
  program.splice(Math.max(0, Math.min(program.length, to)), 0, tile);
  return { ...state, program, pc: 0, progress: 0 };
}
