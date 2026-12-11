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
