// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { runningSessionsByScopeAtom, SessionNavigationToolbar } from '../SessionNavigationToolbar';
import { AWM_EXTENSION_ID } from '../sessionTreeModel';
import { sessionProcessingAtom, sessionRegistryAtom } from '../../../store/atoms/sessions';
import { store } from '@nimbalyst/runtime/store';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { DEFAULT_SESSION_LIST_APPEARANCE } from '../../../../shared/sessionListAppearance';
vi.mock('../../RemoteMachineSelector', () => ({ RemoteMachineSelector: () => null }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));
afterEach(cleanup);
function setup(newSessionProvider?: string, customOptions?: React.ComponentProps<typeof SessionNavigationToolbar>['customOptions']) {
  const props = {
    customOptions,
    workspacePath: '/project', newSessionProvider, search: '', onSearch: vi.fn(), onNew: vi.fn(),
    scope: 'sessions' as const, onScopeChange: vi.fn(),
    sort: 'updated' as const, onSort: vi.fn(), archived: false, onArchive: vi.fn(),
    kanban: false, onKanban: vi.fn(), compact: false, onCompact: vi.fn(), context: false, onContext: vi.fn(), count: 27,
    workFilter: 'all' as const, onWorkFilter: vi.fn(), areas: ['Navigation', 'Builds'],
  };
  render(<Provider store={store}><SessionNavigationToolbar {...props} /></Provider>);
  return props;
}
it('offers the Sessions and AWM switch in the toolbar even with no sessions', () => {
  const onScopeChange = vi.fn();
  const props: React.ComponentProps<typeof SessionNavigationToolbar> = {
    workspacePath: '/project', search: '', onSearch: vi.fn(), onNew: vi.fn(),
    scope: 'sessions', onScopeChange, sort: 'created', archived: false, onArchive: vi.fn(),
    kanban: false, onKanban: vi.fn(), compact: false, onCompact: vi.fn(), context: false, onContext: vi.fn(), count: 0,
  };
  const { rerender } = render(<SessionNavigationToolbar {...props} />);
  expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'AWM', pressed: false }));
  expect(onScopeChange).toHaveBeenLastCalledWith('awm');
  rerender(<SessionNavigationToolbar {...props} scope="awm" />);
  fireEvent.click(screen.getByRole('button', { name: 'Sessions', pressed: false }));
  expect(onScopeChange).toHaveBeenLastCalledWith('sessions');
});
it('counts running sessions on each list switch, with AWM families under AWM', () => {
  const rows = new Map([
    ['plain', { id: 'plain' }],
    ['idle', { id: 'idle' }],
    ['awm-root', { id: 'awm-root', ownerExtensionId: AWM_EXTENSION_ID }],
    ['awm-child', { id: 'awm-child', parentSessionId: 'awm-root' }],
  ]) as unknown as typeof sessionRegistryAtom extends import('jotai').PrimitiveAtom<infer T> ? T : never;
  store.set(sessionRegistryAtom, rows);
  store.set(sessionProcessingAtom('plain'), true);
  store.set(sessionProcessingAtom('awm-child'), true);
  expect(store.get(runningSessionsByScopeAtom)).toBe('1:1');
  setup();
  expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('title')).toBe('1 running');
  expect(screen.getByRole('button', { name: 'AWM' }).getAttribute('title')).toBe('1 running');
  store.set(sessionProcessingAtom('plain'), false);
  store.set(sessionProcessingAtom('awm-child'), false);
  store.set(sessionRegistryAtom, new Map());
});
it('keeps search and creation direct while secondary controls live in the dismissible menu', async () => {
  const props = setup();
  fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: 'review' } });
  expect(props.onSearch).toHaveBeenCalledWith('review');
  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  expect(props.onNew).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menuitem', { name: 'Kanban view' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Show archived' }));
  expect(props.onArchive).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'My last message first' }));
  expect(props.onSort).toHaveBeenCalledWith('created');
  expect(props.onNew).toHaveBeenCalledOnce();
});

it('filters by remaining work or area using a keyboard-accessible menu and can clear the filter', async () => {
  const props = setup();
  fireEvent.click(screen.getByRole('button', { name: 'Filter sessions: All sessions' }));
  const menu = await screen.findByRole('menu');
  fireEvent.keyDown(menu, { key: 'Home' });
  expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'All sessions' }));
  fireEvent.keyDown(menu, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Has remaining work' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Has remaining work' }));
  expect(props.onWorkFilter).toHaveBeenLastCalledWith('remaining');
  fireEvent.click(screen.getByRole('button', { name: 'Filter sessions: All sessions' }));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Navigation' }));
  expect(props.onWorkFilter).toHaveBeenLastCalledWith('area:Navigation');
  fireEvent.click(screen.getByRole('button', { name: 'Filter sessions: All sessions' }));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'All sessions' }));
  expect(props.onWorkFilter).toHaveBeenLastCalledWith('all');
});
it('supports keyboard movement through options and retains access to Kanban', async () => {
  const props = setup();
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  const menu = await screen.findByRole('menu');
  fireEvent.keyDown(menu, { key: 'Home' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Kanban view' }));
  fireEvent.keyDown(menu, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitemcheckbox', { name: 'Show archived' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Kanban view' }));
  expect(props.onKanban).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
});
it('shows the active filter and clears it without erasing the search query', () => {
  const change = vi.fn();
  render(<SessionNavigationToolbar workspacePath="/project" search="build" onSearch={vi.fn()} onNew={vi.fn()} scope="sessions" onScopeChange={vi.fn()} sort="updated" onSort={vi.fn()} archived={false} onArchive={vi.fn()} kanban={false} onKanban={vi.fn()} compact={false} onCompact={vi.fn()} context={false} onContext={vi.fn()} count={3} workFilter="review" onWorkFilter={change} />);
  fireEvent.click(screen.getByRole('button', { name: 'Clear Needs review filter' }));
  expect(change).toHaveBeenCalledWith('all');
  expect((screen.getByRole('textbox', { name: 'Search sessions' }) as HTMLInputElement).value).toBe('build');
});

it('customizes typography separately from spacing, retains values on reopen, and restores defaults', async () => {
  window.electronAPI = { invoke: vi.fn() } as any;
  await store.set(settingAtom('ui.sessionListAppearance'), DEFAULT_SESSION_LIST_APPEARANCE);
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Customize session list…' }));
  expect((screen.getByRole('spinbutton', { name: 'Summary size' }) as HTMLInputElement).value).toBe('10');
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Title size' }), { target: { value: '17' } });
  await waitFor(() => expect(store.get(settingAtom('ui.sessionListAppearance')).titleSize).toBe(17));
  expect(store.get(settingAtom('ui.sessionListAppearance')).rowPadding).toBe(DEFAULT_SESSION_LIST_APPEARANCE.rowPadding);
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Customize session list…' }));
  expect((screen.getByRole('spinbutton', { name: 'Title size' }) as HTMLInputElement).value).toBe('17');
  fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Provider icon on children' }));
  await waitFor(() => expect(store.get(settingAtom('ui.sessionListAppearance')).showChildIcon).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));
  await waitFor(() => expect(store.get(settingAtom('ui.sessionListAppearance'))).toEqual(DEFAULT_SESSION_LIST_APPEARANCE));
});

it('creates a review-style session with explicit policies without changing default creation', async () => {
  const props = setup();
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'New session with options…' }));
  expect((screen.getByRole('checkbox', { name: 'Generate session summaries' }) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByRole('spinbutton', { name: 'Auto-archive minutes' }) as HTMLInputElement).value).toBe('0');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Generate session summaries' }));
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Auto-archive minutes' }), { target: { value: '30' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
  await waitFor(() => expect(props.onNew).toHaveBeenCalledWith({ generateSummary: false, autoArchiveAfterMinutes: 30, instructionFile: '', skipDefaultInstructions: false }));
});

it('reopens the browser custom policy without applying it to the standard shortcut', async () => {
  const saved = { generateSummary: false, autoArchiveAfterMinutes: 45, instructionFile: 'review.md', skipDefaultInstructions: true };
  const { onNew } = setup('openai-codex', saved);
  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  expect(onNew).toHaveBeenLastCalledWith();
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'New session with options…' }));
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Skip default instruction files' }).checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
  await waitFor(() => expect(onNew).toHaveBeenLastCalledWith(saved));
});

it('uses the bundled Nimbalyst development instructions only when selected', async () => {
  const props = setup('openai-codex');
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'New session with options…' }));
  const profile = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Nimbalyst development' });
  const file = screen.getByRole<HTMLInputElement>('textbox', { name: /Instruction file/ });
  const skipDefaults = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Skip default instruction files' });
  expect(profile.checked).toBe(false);
  fireEvent.change(file, { target: { value: 'reviewer.md' } });
  fireEvent.click(profile);
  expect(file.disabled).toBe(true);
  expect(skipDefaults.checked).toBe(true);
  fireEvent.click(profile);
  expect(file.value).toBe('reviewer.md');
  expect(file.disabled).toBe(false);
  fireEvent.click(profile);
  fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
  await waitFor(() => expect(props.onNew).toHaveBeenCalledWith({
    generateSummary: true,
    autoArchiveAfterMinutes: 0,
    instructionFile: 'builtin:nimbalyst-development',
    skipDefaultInstructions: true,
  }));
});
it('submits an Antigravity CLI profile with default rules excluded', async () => {
  const props = setup('antigravity-acp');
  fireEvent.click(screen.getByRole('button', { name: 'Session options' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'New session with options…' }));
  fireEvent.change(screen.getByRole('textbox', { name: /Instruction file/ }), { target: { value: 'reviewer.md' } });
  expect((screen.getByRole('checkbox', { name: 'Skip default instruction files' }) as HTMLInputElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
  await waitFor(() => expect(props.onNew).toHaveBeenCalledWith(expect.objectContaining({
    instructionFile: 'reviewer.md',
    skipDefaultInstructions: true,
  })));
});
