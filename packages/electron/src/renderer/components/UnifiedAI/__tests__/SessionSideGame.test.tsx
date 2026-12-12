// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionSideGame } from '../SessionSideGame';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openGame(random = 0.999) {
  vi.spyOn(Math, 'random').mockReturnValue(random);
  render(<SessionSideGame />);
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
