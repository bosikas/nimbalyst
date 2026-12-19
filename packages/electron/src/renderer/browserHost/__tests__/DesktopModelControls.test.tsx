import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DesktopModelControls, type ComposerOptions } from '../DesktopModelControls';

const options: ComposerOptions = {
  defaultModel: 'openai-codex:gpt-5.5',
  defaultEffortLevel: 'high',
  grouped: {
    'openai-codex': [
      { provider: 'openai-codex', id: 'openai-codex:gpt-5.5', name: 'GPT-5.5' },
      { provider: 'openai-codex', id: 'openai-codex:gpt-5.4', name: 'GPT-5.4' },
      { provider: 'openai-codex', id: 'openai-codex:private', name: 'Unavailable', unavailable: true },
    ],
    opencode: [{
      provider: 'opencode', id: 'opencode:reasoner', name: 'Reasoner',
      effortLevels: ['low', 'high'], supportsThinkingOff: true,
    }],
  },
};

it('keeps focus inside the composer while changing supported draft settings', () => {
  const change = vi.fn();
  const ui = (settings = {}) => <DesktopModelControls settings={settings} options={options} change={change} />;
  const { rerender } = render(ui());
  const trigger = screen.getByRole('button', { name: 'Choose model' });
  fireEvent.click(trigger);
  expect(screen.queryByText(/Unavailable/)).toBeNull();
  expect(screen.queryByRole('group', { name: 'Thinking' })).toBeNull();
  const model = screen.getByText('OpenCode · Reasoner');
  model.focus();
  fireEvent.click(model);
  expect(change).toHaveBeenLastCalledWith({ model: 'opencode:reasoner' });
  rerender(ui({ model: 'opencode:reasoner' }));
  expect(document.activeElement).toBe(model);
  expect(screen.queryByText('Medium')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Effort' })).toBeNull();
  const reasoning = screen.getByRole('button', { name: /High/ });
  fireEvent.click(reasoning);
  expect(screen.queryByRole('group', { name: 'Model' })).toBeNull();
  fireEvent.click(screen.getByText('Off'));
  expect(change).toHaveBeenLastCalledWith({ thinkingMode: 'disabled' });
  rerender(ui({ model: 'opencode:reasoner', thinkingMode: 'disabled' }));
  fireEvent.click(screen.getByText('Low'));
  expect(change).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText('Automatic'));
  expect(change).toHaveBeenLastCalledWith({ thinkingMode: undefined });
  fireEvent.keyDown(reasoning, { key: 'Escape' });
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(reasoning);
});

it('limits a running session to its own provider and labels changes for the next turn', () => {
  const change = vi.fn();
  render(<DesktopModelControls settings={{}} options={options} change={change} startedProvider="openai-codex" processing />);
  fireEvent.click(screen.getByRole('button', { name: /Next turn/ }));
  expect(screen.queryByRole('group', { name: 'Model' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
  const group = within(screen.getByRole('group', { name: 'Model' }));
  expect(group.queryByText('OpenCode · Reasoner')).toBeNull();
  expect(group.getByText('Codex · GPT-5.5').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(group.getByText('Codex · GPT-5.4'));
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Next turn/ }));
  fireEvent.click(screen.getByText('Planning'));
  expect(change).toHaveBeenCalledWith({ mode: 'planning' });
  fireEvent.click(screen.getByText('Low'));
  expect(change).toHaveBeenLastCalledWith({ effortLevel: 'low' });
});
