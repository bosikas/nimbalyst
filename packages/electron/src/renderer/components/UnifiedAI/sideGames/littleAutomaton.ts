// Little Automaton: an idle programming game. The player writes a short loop of
// instruction tiles and a robot runs it on a garden grid. All rules are pure
// functions so the component only renders state and the tests can drive them.

export const littleAutomatonSettingsKey = 'sideGameLittleAutomaton';
const awayThresholdSeconds = 10;
const awayCapSeconds = 8 * 3600;
const awayEfficiency = 0.5;
const maxStepsPerRun = 20000;

export const crops = {
  radish: { name: 'Radish', grow: 5, value: 1 },
  carrot: { name: 'Carrot', grow: 12, value: 4 },
  pumpkin: { name: 'Pumpkin', grow: 30, value: 15 },
} as const;
export type CropId = keyof typeof crops;

export const instructions = {
  right: { label: 'Move →', price: 0 },
  down: { label: 'Move ↓', price: 0 },
  left: { label: 'Move ←', price: 15 },
  up: { label: 'Move ↑', price: 15 },
  plantRadish: { label: 'Plant radish', price: 0 },
  harvest: { label: 'Harvest', price: 0 },
  ifRipe: { label: 'If ripe', price: 40 },
  water: { label: 'Water', price: 60 },
  ifEmpty: { label: 'If empty', price: 80 },
  plantCarrot: { label: 'Plant carrot', price: 100 },
  plantPumpkin: { label: 'Plant pumpkin', price: 600 },
} as const;
export type InstructionId = keyof typeof instructions;
const instructionIds = Object.keys(instructions) as InstructionId[];
const starterInstructions = instructionIds.filter(id => instructions[id].price === 0);

export const instructionHelp: Record<InstructionId, string> = {
  right: 'Step one cell right, wrapping to the start of the row.',
  down: 'Step one cell down, wrapping to the top.',
  left: 'Step one cell left, wrapping to the end of the row.',
  up: 'Step one cell up, wrapping to the bottom.',
  plantRadish: 'Plant a radish on empty soil.',
  harvest: 'Pick a ripe crop and sell it.',
  ifRipe: 'Skip the next tile unless this crop is ripe.',
  water: 'Halve the growing time left on this crop.',
  ifEmpty: 'Skip the next tile unless this cell is empty.',
  plantCarrot: 'Plant a carrot on empty soil.',
  plantPumpkin: 'Plant a pumpkin on empty soil.',
};

const plants: Partial<Record<InstructionId, CropId>> = {
  plantRadish: 'radish', plantCarrot: 'carrot', plantPumpkin: 'pumpkin',
};

export const upgrades = {
  speed: { name: 'Faster motor', max: 8, cost: (level: number) => 25 * 3 ** level },
  memory: { name: 'More memory', max: 6, cost: (level: number) => 30 * 4 ** level },
  land: { name: 'Bigger garden', max: 3, cost: (level: number) => 200 * 8 ** level },
} as const;
export type UpgradeId = keyof typeof upgrades;

export interface Cell {
  crop: CropId | null;
  /** Seconds until ripe; 0 means ripe. */
  grow: number;
}

export interface AutomatonState {
  version: 1;
  coins: number;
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

export function stepsPerSecond(state: Pick<AutomatonState, 'levels'>) {
  return 1.5 ** state.levels.speed;
}

export function programSlots(state: Pick<AutomatonState, 'levels'>) {
  return 4 + 2 * state.levels.memory;
}

function emptyCells(size: number): Cell[] {
  return Array.from({ length: size * size }, () => ({ crop: null, grow: 0 }));
}

export function newAutomaton(now: number): AutomatonState {
  return {
    version: 1, coins: 0, harvested: 0, program: [], pc: 0, robot: 0, cells: emptyCells(3), progress: 0,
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
  const unlocked = Array.isArray(data.unlocked) ? data.unlocked.filter(isInstruction) : [];
  const program = Array.isArray(data.program) ? data.program.filter(isInstruction) : [];
  const cells = emptyCells(size).map((cell, i) => {
    const old = data.cells?.[i];
    return old && typeof old.crop === 'string' && old.crop in crops
      ? { crop: old.crop as CropId, grow: Math.min(crops[old.crop as CropId].grow, count(old.grow)) }
      : cell;
  });
  return {
    ...fresh,
    coins: count(data.coins),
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

function grow(cells: Cell[], seconds: number) {
  if (seconds <= 0) return cells;
  return cells.map(cell => cell.crop && cell.grow > 0 ? { ...cell, grow: Math.max(0, cell.grow - seconds) } : cell);
}

function move(robot: number, size: number, dx: number, dy: number) {
  const x = (robot % size + dx + size) % size;
  const y = (Math.floor(robot / size) + dy + size) % size;
  return y * size + x;
}

/** Runs one instruction. Mutates the working copies passed in by `run`. */
function step(state: AutomatonState): AutomatonState {
  const size = gridSize(state);
  const op = state.program[state.pc];
  const cell = state.cells[state.robot];
  let { robot, coins, harvested, cells } = state;
  let next = state.pc + 1;
  const setCell = (value: Cell) => {
    cells = cells.map((c, i) => i === robot ? value : c);
  };

  if (op === 'right') robot = move(robot, size, 1, 0);
  else if (op === 'left') robot = move(robot, size, -1, 0);
  else if (op === 'down') robot = move(robot, size, 0, 1);
  else if (op === 'up') robot = move(robot, size, 0, -1);
  else if (op === 'harvest' && cell.crop && cell.grow === 0) {
    coins += crops[cell.crop].value;
    harvested += 1;
    setCell({ crop: null, grow: 0 });
  } else if (op === 'water' && cell.crop && cell.grow > 0) setCell({ ...cell, grow: cell.grow / 2 });
  else if (op === 'ifRipe' && !(cell.crop && cell.grow === 0)) next += 1;
  else if (op === 'ifEmpty' && cell.crop) next += 1;
  else if (plants[op] && !cell.crop) {
    const crop = plants[op]!;
    setCell({ crop, grow: crops[crop].grow });
  }
  return { ...state, robot, coins, harvested, cells, pc: next % state.program.length };
}

/** Runs the farm for `seconds`: crops grow continuously and the robot steps at its speed. */
export function run(state: AutomatonState, seconds: number): AutomatonState {
  if (!state.program.length) return { ...state, cells: grow(state.cells, seconds), progress: 0 };
  const speed = stepsPerSecond(state);
  let next = state;
  let left = seconds;
  for (let steps = 0; steps < maxStepsPerRun; steps += 1) {
    const untilStep = (1 - next.progress) / speed;
    if (untilStep > left) {
      return { ...next, cells: grow(next.cells, left), progress: next.progress + left * speed };
    }
    left -= untilStep;
    next = step({ ...next, cells: grow(next.cells, untilStep), progress: 0 });
  }
  return { ...next, cells: grow(next.cells, left) };
}

/**
 * Coins per second the current program settles into. Runs it on an empty
 * garden for ten minutes and averages the last five, so slow starts and
 * one-off harvests do not inflate the figure.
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
  const next = { ...state, coins: state.coins + coins, cells: grow(state.cells, seconds), savedAt: now };
  return { state: next, away: coins ? { seconds, coins } : undefined };
}

export function addInstruction(state: AutomatonState, id: InstructionId): AutomatonState {
  if (!state.unlocked.includes(id) || state.program.length >= programSlots(state)) return state;
  return { ...state, program: [...state.program, id], pc: 0, progress: 0 };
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
