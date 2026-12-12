// @vitest-environment jsdom
import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { activeExtensionPanelAtom } from '../../../store/atoms/extensionPanels';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { SessionExtensionShortcuts } from '../SessionExtensionShortcuts';

const registry = vi.hoisted(() => ({
  panels: [] as { id: string; title: string; icon: string }[],
  notify: () => {},
}));

vi.mock('../../../extensions/panels/PanelRegistry', () => ({
  getPanelsByPlacement: (placement: string) => placement === 'fullscreen' ? registry.panels : [],
  subscribeToPanelRegistry: (notify: () => void) => {
    registry.notify = notify;
    return () => { registry.notify = () => {}; };
  },
}));

afterEach(cleanup);

it('opens registered shortcuts in the current workspace and follows panel availability', () => {
  const store = createStore();
  store.set(activeWorkspacePathAtom, '/first');
  registry.panels = [{ id: 'other.panel', title: 'Other', icon: 'folder' }];
  render(<Provider store={store}><SessionExtensionShortcuts /></Provider>);
  expect(screen.queryByRole('navigation')).toBeNull();

  const panels = [
    { id: 'com.marius.awm.awm', title: 'AWM', icon: 'smart_toy' },
    { id: 'com.marius.backlog.aifredas-backlog', title: 'Backlog', icon: 'checklist' },
    { id: 'com.marius.prreview.pr-review', title: 'PR Review', icon: 'rate_review' },
  ];
  registry.panels = [...registry.panels, ...panels.slice().reverse()];
  act(() => registry.notify());
  const buttons = screen.getAllByRole('button');
  expect(buttons).toHaveLength(3);
  panels.forEach(({ title, id }, index) => {
    expect(buttons[index]).toBe(screen.getByRole('button', { name: title }));
    fireEvent.click(buttons[index]);
    expect(store.get(activeExtensionPanelAtom)).toBe(id);
  });
  store.set(activeWorkspacePathAtom, '/second');
  expect(store.get(activeExtensionPanelAtom)).toBeNull();
  registry.panels = panels.slice(1);
  act(() => registry.notify());
  expect(screen.queryByRole('button', { name: 'AWM' })).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(2);
});
