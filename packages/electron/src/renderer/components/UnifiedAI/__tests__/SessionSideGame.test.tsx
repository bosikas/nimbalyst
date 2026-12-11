// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionSideGame } from '../SessionSideGame';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
