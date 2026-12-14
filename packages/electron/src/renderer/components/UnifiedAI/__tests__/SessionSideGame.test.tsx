// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { SessionSideGame } from '../SessionSideGame';
import { sideGameOpenAtom, sideGameRemoteSavesAtom, sideGameSelectedAtom } from '../../../store/atoms/sideGames';
import { registerSideGameSaveListener } from '../../../store/listeners/sideGameSaveListeners';

afterEach(() => {
  cleanup();
  store.set(sideGameOpenAtom, false);
  store.set(sideGameSelectedAtom, null);
  store.set(sideGameRemoteSavesAtom, {});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderPanel() {
  return render(<Provider store={store}><SessionSideGame /></Provider>);
}

function openGame(random = 0.999) {
  vi.spyOn(Math, 'random').mockReturnValue(random);
  renderPanel();
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
}

function pick(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function chooseGame(value: string) {
  fireEvent.change(screen.getByRole('combobox', { name: 'Choose a game' }), { target: { value } });
}

function simulateFrames() {
  let time = 0;
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => frames.delete(frame));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });

  return (duration: number, interval = 50) => act(() => {
    const end = time + duration;
    while (time < end) {
      time += interval;
      const scheduled = [...frames.values()];
      frames.clear();
      scheduled.forEach(callback => callback(time));
    }
  });
}

describe('Needle Dive', () => {
  it('banks points at a checkpoint after three gates', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('needleDive');
    const board = screen.getByRole('button', { name: 'Start dive' });
    const hold = () => fireEvent.keyDown(board, { key: ' ' });
    const release = () => fireEvent.keyUp(board, { key: ' ' });

    hold();
    advance(810, 10);
    release();
    advance(710, 10);
    hold();
    advance(420, 10);
    release();
    advance(260, 10);
    hold();
    advance(360, 10);
    expect(screen.getByRole('status').textContent).toMatch(/Banked 0 · Unbanked [1-9]/);
    release();
    advance(400, 10);
    hold();
    advance(500, 10);
    expect(screen.getByRole('status').textContent).toMatch(/Banked [1-9] · Unbanked 0/);
  });

  it('pauses on hide and resumes the same flight until a collision', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('needleDive');
    fireEvent.keyDown(screen.getByRole('button', { name: 'Start dive' }), { key: ' ' });
    advance(300, 10);
    fireEvent.keyUp(screen.getByRole('button', { name: 'Steer right' }), { key: ' ' });
    pick('Hide game');
    advance(3000, 10);
    pick('Play');
    pick('Resume dive');
    advance(2000, 10);
    expect(screen.getByRole('button', { name: 'Try again' }).textContent).toContain('Clipped the canyon');
    pick('New round');
    expect(screen.getByRole('button', { name: 'Start dive' }).textContent).toBe('Start dive');
  });
});

describe('Ripple Shot', () => {
  it('consumes a marble, scores a target and preserves the shot across games', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('rippleShot');
    pick('Fire marble');
    advance(280, 10);
    expect(screen.getByRole('status').textContent).toContain('3 left · Score 1');

    chooseGame('cargoDrop');
    advance(5000, 10);
    chooseGame('rippleShot');
    pick('Resume shot');
    advance(5000, 10);
    expect(screen.getByRole('status').textContent).toContain('3 left · Score 1');
    pick('Fire marble');
    expect(screen.getByRole('status').textContent).toContain('2 left');
  });
});

describe('Cargo Drop', () => {
  it('lands a crate and preserves its score on retry after a missed drop', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('cargoDrop');
    pick('Start shift');
    pick('Drop cargo');
    advance(760, 10);
    expect(screen.getByRole('status').textContent).toBe('Cargo 1 · Score 1 · Best 1');

    advance(1800, 10);
    pick('Drop cargo');
    advance(1500, 10);
    pick('Try again');
    expect(screen.getByRole('status').textContent).toBe('Cargo 0 · Score 0 · Best 1');
  });
});

describe('Comet Hop', () => {
  function startFlight() {
    const advance = simulateFrames();
    openGame(0);
    pick('Start run');
    return advance;
  }

  it('scores a dodge, ends on a collision, and keeps the best score on retry', () => {
    const fly = startFlight();
    pick('Swap lanes');
    fly(1650);
    expect(screen.getByRole('status').textContent).toBe('Score 1 · Best 1');
    pick('Swap lanes');
    fly(1100);
    expect(screen.getByRole('status').textContent).toBe('Crash! Score 1 · Best 1');
    pick('Try again');
    expect(screen.getByRole('status').textContent).toBe('Score 0 · Best 1');
  });

  it('stops advancing while paused and continues the same flight on resume', () => {
    const fly = startFlight();
    pick('Swap lanes');
    fly(1100);
    pick('Pause');
    fly(3000);
    expect(screen.getByRole('status').textContent).toBe('Score 0 · Best 0');
    pick('Resume run');
    fly(600);
    expect(screen.getByRole('status').textContent).toBe('Score 1 · Best 1');
  });

  it('pauses an active flight when switching games or hiding the panel', () => {
    const fly = startFlight();
    chooseGame('needleDive');
    fly(3000);
    chooseGame('cometHop');
    pick('Resume run');
    pick('Hide game');
    fly(3000);
    pick('Play');
    expect(screen.getByRole('status').textContent).toBe('Score 0 · Best 0');
    pick('Resume run');
    pick('Swap lanes');
    fly(1650);
    expect(screen.getByRole('status').textContent).toBe('Score 1 · Best 1');
  });
});

describe('Live Wire', () => {
  it('only powers matching connections, keeps rotations and unlocks a larger puzzle', () => {
    openGame(0);
    chooseGame('liveWire');
    pick('Source, down, lit');
    chooseGame('cometHop');
    chooseGame('liveWire');
    pick('Source, left, lit');
    expect(screen.getByRole('status').textContent).toBe('1/9 lit · Moves 2');
    pick('Source, up, lit');
    expect(screen.getByRole('status').textContent).toBe('All connected! · Moves 3');
    pick('Larger grid');
    expect(screen.getByRole('status').textContent).toContain('/16 lit · Moves 0');
    pick('New round');
    expect(screen.getByRole('status').textContent).toContain('/9 lit · Moves 0');
  });
});

describe('Dice Heist', () => {
  it('offers one rescue, then loses an unbanked bag on a 1', () => {
    openGame();
    chooseGame('diceHeist');
    pick('Roll');
    vi.mocked(Math.random).mockReturnValue(0);
    pick('Roll');
    chooseGame('liveWire');
    chooseGame('diceHeist');
    pick('Rescue 6');
    expect(screen.getByRole('status').textContent).toBe('Bank 6/40 · 4 left');
    vi.mocked(Math.random).mockReturnValueOnce(0.7);
    pick('Roll');
    pick('Roll');
    expect(screen.getByRole('status').textContent).toBe('Bank 6/40 · 3 left');
    for (let i = 0; i < 3; i++) pick('Roll');
    expect(screen.getByRole('status').textContent).toBe('Bank 6/40 · 0 left');
    pick('Play again');
    expect(screen.getByRole('status').textContent).toBe('Bank 0/40 · 5 left');
  });

  it('wins only once the player banks the goal', () => {
    openGame();
    chooseGame('diceHeist');
    for (let i = 0; i < 7; i++) pick('Roll');
    expect(screen.getByRole('status').textContent).toContain('Bank 0/40');
    pick('Bank 42');
    expect(screen.getByRole('status').textContent).toContain('Bank 42/40');
    expect(screen.queryByRole('button', { name: 'Roll' })).toBeNull();
    pick('Play again');
  });
});

describe('Deep Drill', () => {
  const now = Date.UTC(2026, 11, 14, 12);
  let saved: unknown;
  const invoke = vi.fn(async (channel: string, _key: string, value?: unknown) => {
    if (channel === 'app-settings:get') return saved;
    saved = value;
    return undefined;
  });

  async function openDrill(progress: unknown) {
    saved = progress;
    invoke.mockClear();
    vi.useFakeTimers({ now });
    vi.stubGlobal('electronAPI', { invoke });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    openGame();
    chooseGame('deepDrill');
    await act(async () => {});
  }

  afterEach(() => vi.useRealTimers());

  it('digs by hand at full price, buys a rig and keeps digging between saves', async () => {
    await openDrill(undefined);
    expect(screen.queryByText(/Rigs give digging power/)).toBeNull();
    pick('How to play');
    expect(screen.getByText(/Rigs give digging power/)).toBeDefined();
    for (let i = 0; i < 10; i++) pick('Dig for $1');
    pick('Buy Hand drill for $10');
    expect(screen.getByRole('status').textContent).toBe('$0 · 0.19 m/s · $0.02/s');
    for (let i = 0; i < 20; i++) act(() => vi.advanceTimersByTime(250));
    fireEvent.click(screen.getByRole('button', { name: 'Hide game' }));
    expect(saved).toMatchObject({ rigs: [1, 0, 0, 0, 0, 0], depth: expect.closeTo(10.6, 1), money: expect.closeTo(0.1, 5) });
  });

  it('pays up to eight hours away, then trades depth for Cores on a rebore', async () => {
    await openDrill({ rigs: [10, 10, 10], savedAt: now - 10 * 3600 * 1000 });
    expect(screen.getByRole('note').textContent).toContain('Away 8 h: +1.51K m, +$1.20M');
    pick('Rebore');
    pick('Rebore for 11 Cores');
    expect(saved).toMatchObject({ rigs: [0, 0, 0, 0, 0, 0], depth: 0, rebores: 1 });
    pick('Buy Head start for 3 Cores');
    pick('Rigs');
    expect(screen.getByRole('button', { name: 'Buy Hand drill for $10' })).toHaveProperty('disabled', false);
  });

  it('overheats in overdrive, cools down, then allows overdrive again', async () => {
    await openDrill({ rigs: [10], savedAt: now });
    const heat = () => screen.getByRole('meter', { name: 'Drill heat' }).getAttribute('aria-valuenow');
    const before = screen.getByRole('status').textContent;
    pick('Overdrive');
    expect(screen.getByRole('status').textContent).not.toBe(before);
    for (let i = 0; i < 42; i++) act(() => vi.advanceTimersByTime(250));
    expect(Number(heat())).toBeGreaterThan(90);
    expect(screen.getByRole('button', { name: 'Cooling…' })).toHaveProperty('disabled', true);
    for (let i = 0; i < 60; i++) act(() => vi.advanceTimersByTime(250));
    expect(heat()).toBe('0');
    expect(screen.getByRole('button', { name: 'Overdrive' })).toHaveProperty('disabled', false);
  });

  it('flies to a new planet for Star Shards and keeps relics bought with them', async () => {
    await openDrill({ bestDepth: 5000, record: 5000, cores: 40, savedAt: now });
    pick('Planets');
    pick('Fly to Frost for 3 Star Shards');
    expect(saved).toMatchObject({ planet: 1, shards: 3, cores: 0, bestDepth: 0 });
    pick('Buy Drill heads for 1 Star Shards');
    expect(saved).toMatchObject({ shards: 2, relics: { drillHeads: 1 } });
    expect(screen.getByText(/Fossil shell/)).toBeDefined();
  });
});

describe('Spire Siege', () => {
  const now = Date.UTC(2026, 11, 14, 12);
  let saved: unknown;
  const invoke = vi.fn(async (channel: string, _key: string, value?: unknown) => {
    if (channel === 'app-settings:get') return saved;
    saved = value;
    return undefined;
  });

  async function openSpire(progress: unknown) {
    saved = progress;
    vi.useFakeTimers({ now });
    vi.stubGlobal('electronAPI', { invoke });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    openGame();
    chooseGame('spireSiege');
    await act(async () => {});
  }

  function wait(seconds: number) {
    for (let i = 0; i < seconds * 4; i++) act(() => vi.advanceTimersByTime(250));
  }

  afterEach(() => vi.useRealTimers());

  it('kills monsters by hand at full gold, hires a hero and counts kills toward the next floor', async () => {
    await openSpire(undefined);
    for (let i = 0; i < 50; i++) pick('Attack Moss slime for 1');
    expect(screen.getByRole('status').textContent).toBe('10 gold · 0 dps · 5/10 to climb');
    pick('Level up Squire for 10 gold');
    expect(screen.getByRole('status').textContent).toBe('0 gold · 1 dps · 5/10 to climb');
    expect(screen.queryByRole('button', { name: /Level up Hedge mage/ })).toBeNull();
  });

  it('rallies for double damage, then recharges', async () => {
    await openSpire({ heroes: [10], savedAt: now });
    expect(screen.getByRole('status').textContent).toContain('20 dps');
    pick('Rally ×2');
    expect(screen.getByRole('status').textContent).toContain('40 dps');
    wait(16);
    expect(screen.getByRole('status').textContent).toContain('20 dps');
    expect(screen.getByRole('button', { name: /Rally in/ })).toHaveProperty('disabled', true);
  });

  it('drops back a floor when the boss clock runs out, then lets the player retry', async () => {
    await openSpire({ floor: 5, highest: 5, heroes: [1] });
    expect(screen.getByText('Floor 5 · Boss')).toBeDefined();
    wait(31);
    expect(screen.getByText('Floor 4')).toBeDefined();
    expect(screen.getByRole('status').textContent).not.toContain('to climb');
    pick('Fight the boss');
    expect(screen.getByText('Floor 5 · Boss')).toBeDefined();
    expect(screen.getByRole('meter', { name: 'Boss timer' }).getAttribute('aria-valuenow')).toBe('30');
  });

  it('keeps climbing while away, offers boons for new bosses and ascends for Embers', async () => {
    await openSpire({ floor: 24, highest: 24, heroes: [0, 0, 0, 0, 10], savedAt: now - 3600 * 1000 });
    expect(screen.getByRole('note').textContent).toContain('Away 1 h: +2.51M gold, 11 new floors from 683 kills');
    expect(screen.getByRole('group', { name: 'Choose a boon' })).toBeDefined();
    pick('Take Momentum');
    pick('Ascend (5)');
    pick('Ascend for 12 Embers');
    expect(saved).toMatchObject({ floor: 1, highest: 1, heroes: [0, 0, 0, 0, 0, 0, 0, 0], boons: [], embers: 17, ascensions: 1 });
  });

  it('transcends past floor 125 for Stars that buy lasting perks', async () => {
    await openSpire({ floor: 125, highest: 126, embers: 50, embersEarned: 400, savedAt: now });
    pick('Transcend');
    pick('Transcend for 4 Stars');
    expect(saved).toMatchObject({ embers: 0, embersEarned: 0, stars: 4, transcends: 1, highest: 1 });
    pick('Buy Starfire for 1 Stars');
    expect(saved).toMatchObject({ stars: 3, starPerks: { starfire: 1 } });
  });
});

describe('Little Automaton', () => {
  const now = Date.UTC(2026, 11, 14, 12);
  let saved: unknown;
  const invoke = vi.fn(async (channel: string, _key: string, value?: unknown) => {
    if (channel === 'app-settings:get') return saved;
    saved = value;
    return undefined;
  });

  async function openAutomaton(progress: unknown) {
    saved = progress;
    vi.useFakeTimers({ now });
    vi.stubGlobal('electronAPI', { invoke });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    openGame();
    chooseGame('littleAutomaton');
    await act(async () => {});
  }

  afterEach(() => vi.useRealTimers());

  it('runs the program the player builds and sells a ripe crop', async () => {
    await openAutomaton(undefined);
    pick('Add Plant radish');
    pick('Add Harvest');
    pick('Add Next cell');
    pick('Remove step 3, Next cell');
    expect(screen.getByRole('status').textContent).toBe('0 coins · earns ~5/min');
    for (let i = 0; i < 20; i++) act(() => vi.advanceTimersByTime(250));
    expect(screen.getByRole('status').textContent).toBe('0 coins · earns ~5/min');
    for (let i = 0; i < 8; i++) act(() => vi.advanceTimersByTime(250));
    expect(screen.getByRole('status').textContent).toBe('0.5 coins · earns ~5/min');
    expect(saved).toMatchObject({ program: ['plantRadish', 'harvest'] });
  });

  it('pays half the program rate while away and spends coins on new tiles and land', async () => {
    await openAutomaton({ coins: 210, program: ['plantRadish', 'harvest'], savedAt: now - 3600 * 1000 });
    expect(screen.getByRole('note').textContent).toContain('Away 1 h: +150 coins');
    pick('Shop');
    pick('Unlock Water for 60 coins');
    pick('Buy Bigger garden for 300 coins');
    expect(screen.getByRole('status').textContent).toBe('0 coins · earns ~5/min');
    expect(screen.getByRole('img', { name: 'Garden, 0 of 16 cells planted' })).toBeDefined();
    pick('Program');
    expect(screen.getByRole('button', { name: 'Add Water' })).toBeDefined();
  });

  it('reorders tiles by dragging or arrow keys and drops new tiles where they land', async () => {
    await openAutomaton({ program: ['plantRadish', 'harvest', 'next'], savedAt: now });
    const step = (name: string) => screen.getByLabelText(name).closest('li')!;
    fireEvent.dragStart(step('Step 3, Next cell'));
    fireEvent.dragOver(step('Step 1, Plant radish'));
    fireEvent.drop(step('Step 1, Plant radish'));
    expect(saved).toMatchObject({ program: ['next', 'plantRadish', 'harvest'] });
    fireEvent.keyDown(screen.getByLabelText('Step 1, Next cell'), { key: 'ArrowRight' });
    expect(saved).toMatchObject({ program: ['plantRadish', 'next', 'harvest'] });
    fireEvent.dragStart(screen.getByRole('button', { name: 'Add Harvest' }));
    fireEvent.dragOver(step('Step 1, Plant radish'));
    fireEvent.drop(step('Step 1, Plant radish'));
    expect(saved).toMatchObject({ program: ['harvest', 'plantRadish', 'next', 'harvest'] });
    expect(screen.getByRole('button', { name: 'Add Harvest' })).toHaveProperty('disabled', true);
  });

  it('auto-builds a working program and turns old move tiles into Next cell', async () => {
    await openAutomaton({ program: ['right', 'ifRipe', 'harvest'], unlocked: ['left', 'ifEmpty'], savedAt: now });
    expect(screen.getByLabelText('Step 1, Next cell')).toBeDefined();
    expect(screen.getByLabelText('Step 2, Harvest')).toBeDefined();
    pick('Auto-build');
    expect(saved).toMatchObject({ program: ['harvest', 'plantRadish', 'next'] });
    expect(screen.getByRole('status').textContent).not.toContain('~0/min');
  });

  it('wears soil when the same crop is harvested twice in a row', async () => {
    await openAutomaton({
      program: ['harvest'], savedAt: now,
      cells: [{ crop: 'carrot', grow: 0, soil: 0.5, last: 'carrot' }, { crop: 'carrot', grow: 0, soil: 0.5, last: 'radish' }],
    });
    for (let i = 0; i < 4; i++) act(() => vi.advanceTimersByTime(250));
    expect(screen.getByRole('status').textContent).toMatch(/^1 coins/);
    fireEvent.click(screen.getByRole('button', { name: 'Hide game' }));
    // 0.5 soil, plus one second of rest, minus a carrot's wear.
    expect((saved as { cells: unknown[] }).cells[0]).toMatchObject({ crop: null, soil: expect.closeTo(0.425, 3), last: 'carrot' });
  });

  it('sells the farm for Blueprints that buy lasting perks', async () => {
    await openAutomaton({ coins: 50, earned: 4e6, unlocked: ['ifRipe'], savedAt: now });
    pick('Farm');
    pick('Sell the farm for 6 Blueprints');
    expect(saved).toMatchObject({ coins: 0, earned: 0, blueprints: 6, farmsSold: 1, unlocked: expect.not.arrayContaining(['ifRipe']) });
    pick('Buy Golden seeds for 1 Blueprints');
    expect(saved).toMatchObject({ blueprints: 5, perks: { goldenSeeds: 1 } });
  });
});

describe('Idle game sync', () => {
  const now = Date.UTC(2026, 11, 14, 12);
  let saved: unknown;
  let broadcast: (payload: { key: string; value: unknown }) => void = () => {};
  const invoke = vi.fn(async (channel: string, _key: string, value?: unknown) => {
    if (channel === 'app-settings:get') return saved;
    saved = value;
    return undefined;
  });
  const sets = () => invoke.mock.calls.filter(([channel]) => channel === 'app-settings:set');

  function stubWindow(focused: boolean) {
    saved = undefined;
    invoke.mockClear();
    vi.useFakeTimers({ now });
    vi.stubGlobal('electronAPI', {
      invoke,
      onAppSettingsChanged: (callback: typeof broadcast) => {
        broadcast = callback;
        return () => {};
      },
    });
    vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
  }

  afterEach(() => vi.useRealTimers());

  it('reopens on the chosen game with the same progress after switching sessions', async () => {
    stubWindow(true);
    openGame();
    chooseGame('deepDrill');
    await act(async () => {});
    for (let i = 0; i < 10; i++) pick('Dig for $1');
    cleanup();

    renderPanel();
    await act(async () => {});
    expect(screen.getByRole('combobox', { name: 'Choose a game' })).toHaveProperty('value', 'deepDrill');
    expect(screen.getByRole('status').textContent).toBe('$10 · 0 m/s · $0/s');
  });

  it('follows saves from the window in use and never writes from an unfocused window', async () => {
    stubWindow(false);
    registerSideGameSaveListener();
    openGame();
    chooseGame('deepDrill');
    await act(async () => {});
    act(() => broadcast({ key: 'sideGameDeepDrill', value: { money: 500, rigs: [1], savedAt: now } }));
    act(() => broadcast({ key: 'someOtherSetting', value: { money: 1 } }));
    expect(screen.getByRole('status').textContent).toBe('$500 · 0.2 m/s · $0.02/s');
    for (let i = 0; i < 24; i++) act(() => vi.advanceTimersByTime(250));
    fireEvent.click(screen.getByRole('button', { name: 'Hide game' }));
    expect(sets()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    act(() => window.dispatchEvent(new Event('blur')));
    expect(sets()).toHaveLength(1);
    expect(saved).toMatchObject({ rigs: [1, 0, 0, 0, 0, 0], money: expect.closeTo(500.12, 5) });
  });
});

describe('Echo Orbit', () => {
  it('replays interrupted flashes, checks the order, then adds a beat and keeps the best on a miss', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('echoOrbit');
    vi.mocked(Math.random).mockReturnValueOnce(0).mockReturnValueOnce(0.25);
    pick('Start pattern');
    advance(500, 10);
    expect(screen.getByRole('button', { name: 'Planet 1' }).dataset.flash).toBe('true');
    pick('Planet 2');
    pick('Hide game');
    advance(5000, 10);
    pick('Play');
    pick('Resume pattern');
    advance(3300, 10);
    pick('Replay pattern');
    advance(3300, 10);
    pick('Planet 1');
    fireEvent.keyDown(screen.getByRole('button', { name: 'Planet 2' }), { key: '2' });
    pick('Planet 5');
    expect(screen.getByRole('status').textContent).toBe('Watch · Best 3 · 4 beats');
    advance(4000, 10);
    expect(screen.queryByRole('button', { name: 'Replay pattern' })).toBeNull();
    pick('Planet 2');
    expect(screen.getByRole('status').textContent).toContain('Pattern 1 2 5 5');
    pick('Try again');
    expect(screen.getByRole('status').textContent).toBe('Watch · Best 3 · 3 beats');
  });
});

describe('Pollen Dash', () => {
  it('charges a single penalty while crossing a beetle', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('pollenDash');
    pick('Start dash');
    const board = screen.getByRole('button', { name: 'Pause' });
    fireEvent.keyDown(board, { key: 'ArrowUp' });
    fireEvent.keyDown(board, { key: 'ArrowRight' });
    advance(750, 10);
    expect(screen.getByRole('status').textContent).toBe('28s · Score 0 · Best 0');
  });

  it('steers diagonally, chains flowers, pauses and keeps the best after time runs out', () => {
    const advance = simulateFrames();
    openGame();
    chooseGame('pollenDash');
    pick('Start dash');
    const board = screen.getByRole('button', { name: 'Pause' });
    fireEvent.keyDown(board, { key: 'ArrowDown' });
    fireEvent.keyDown(board, { key: 'ArrowLeft' });
    advance(300, 10);
    expect(screen.getByRole('status').textContent).toContain('Score 1');
    fireEvent.keyUp(board, { key: 'ArrowLeft' });
    fireEvent.keyDown(board, { key: 'ArrowRight' });
    advance(580, 10);
    expect(screen.getByRole('status').textContent).toContain('Score 3');
    chooseGame('diceHeist');
    advance(31000, 25);
    chooseGame('pollenDash');
    pick('Resume dash');
    expect(screen.getByRole('status').textContent).toBe('30s · Score 3 · Best 3');
    advance(31000, 25);
    pick('Try again');
    expect(screen.getByRole('status').textContent).toBe('30s · Score 0 · Best 3');
  });
});
