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
  // The default keeps Pair Up's deal in its original order.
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

describe('Pair Up', () => {
  it('keeps a mismatch visible until the next pick, then allows those tiles to be matched', () => {
    openGame();
    pick('Tile 1');
    pick('Tile 1, Diamond');
    pick('Tile 3');
    expect(screen.getByRole('status').textContent).toBe('0 of 6 pairs · No match');

    pick('Tile 2');
    pick('Tile 1');
    expect(screen.getByRole('status').textContent).toBe('1 of 6 pairs');
    expect(screen.getByRole('button', { name: 'Tile 1, Diamond, matched' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: 'Tile 3' }).getAttribute('aria-disabled')).toBe('false');
  });

  it('resumes a hidden round, detects a win, and deals a new board on reset', () => {
    openGame();
    pick('Tile 1');
    pick('Hide game');
    expect(screen.queryByRole('region', { name: 'Pair Up' })).toBeNull();
    pick('Play');
    pick('Tile 2');
    expect(screen.getByRole('status').textContent).toBe('1 of 6 pairs');

    for (let tile = 3; tile <= 12; tile++) pick(`Tile ${tile}`);
    expect(screen.getByRole('status').textContent).toBe('All pairs found!');

    pick('New round');
    expect(screen.getByRole('status').textContent).toBe('0 of 6 pairs');
    expect(screen.getAllByRole('button', { name: /^Tile \d+$/ })).toHaveLength(12);
  });
});

describe('Switchboard', () => {
  it('flips only nearby switches in the selected direction and stops at a solved board', () => {
    openGame(0);
    chooseGame('switchboard');
    expect(screen.getByRole('status').textContent).toBe('2 lights on');

    pick('Switch 2, vertical');
    expect(screen.getByRole('button', { name: 'Switch 2, vertical' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Switch 6, horizontal' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Switch 10, vertical' }).getAttribute('aria-pressed')).toBe('false');

    pick('Switch 2, vertical');
    pick('Switch 1, horizontal');
    expect(screen.getByRole('status').textContent).toBe('All lights off!');
    pick('Switch 1, horizontal');
    expect(screen.getByRole('status').textContent).toBe('All lights off!');

    pick('New round');
    expect(screen.getByRole('status').textContent).toBe('2 lights on');
  });
});

describe('Higher or Lower', () => {
  it('draws a distinct number and tracks correct guesses, misses, and best streak', () => {
    openGame(0.5);
    chooseGame('higherLower');
    expect(screen.getByRole('status').textContent).toContain('Number 5.');

    pick('Higher');
    expect(screen.getByRole('status').textContent).toBe('Number 6. Correct · Streak 1 · Best 1');
    pick('Higher');
    expect(screen.getByRole('status').textContent).toBe('Number 5. Miss · Streak 0 · Best 1');
  });

  it('keeps individual games in progress while switching and only resets the selected game', () => {
    openGame(0.5);
    pick('Tile 1');
    const revealedTile = screen.getByRole('button', { name: /^Tile 1, / }).getAttribute('aria-label');
    chooseGame('higherLower');
    pick('Higher');
    chooseGame('pairUp');
    expect(screen.getByRole('button', { name: /^Tile 1, / }).getAttribute('aria-label')).toBe(revealedTile);

    chooseGame('higherLower');
    expect(screen.getByRole('status').textContent).toContain('Streak 1 · Best 1');
    pick('New round');
    expect(screen.getByRole('status').textContent).toContain('Streak 0 · Best 0');
    chooseGame('pairUp');
    expect(screen.getByRole('button', { name: /^Tile 1, / }).getAttribute('aria-label')).toBe(revealedTile);
  });
});

describe('Comet Hop', () => {
  function startFlight() {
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
    openGame(0);
    chooseGame('cometHop');
    pick('Start run');
    return (duration: number) => act(() => {
      const end = time + duration;
      while (time < end) {
        time += 50;
        const scheduled = [...frames.values()];
        frames.clear();
        scheduled.forEach(callback => callback(time));
      }
    });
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
    chooseGame('pairUp');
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
