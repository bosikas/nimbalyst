// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionSideGame } from '../SessionSideGame';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function openGame() {
  // Keep the deal in its original order, with each pair adjacent.
  vi.spyOn(Math, 'random').mockReturnValue(0.999);
  render(<SessionSideGame />);
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
}

function pick(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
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
