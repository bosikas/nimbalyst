// @vitest-environment jsdom
import React from 'react';
import { Provider } from 'jotai';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: ({ icon }: { icon: string }) => <span data-icon={icon} /> }));
vi.mock('../SessionProviderIcon', () => ({ SessionProviderIcon: () => null }));
vi.mock('../SessionSpawnerLink', () => ({ SessionSpawnerLink: () => null }));
vi.mock('../../../services/ErrorNotificationService', () => ({
  errorNotificationService: { showInfo: vi.fn(), showError: vi.fn() },
}));
import { store } from '@nimbalyst/runtime/store';
import { SessionTree, sessionTreeSearchExpandAtom, useVisibleSessionTreeRows } from '../SessionTree.tsx';
import { SessionMovePicker } from '../SessionMovePicker';
import { WorkstreamEmptyState } from '../WorkstreamEmptyState';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { useSessionTreeMove } from '../useSessionTreeMove';
import {
  sessionRegistryAtom,
  sessionUnreadAtom,
  sessionProcessingAtom,
  pendingSessionRenameAtom,
  selectedWorkstreamAtom,
  setSelectedWorkstreamAtom,
  type SessionMeta,
} from '../../../store/atoms/sessions';
import {
  initWorkstreamState,
  persistSessionHistoryLayoutAtom,
  workstreamStateAtom,
  setTreeExpandedForAtom,
  loadWorkstreamStates,
} from '../../../store/atoms/workstreamState';
import { errorNotificationService } from '../../../services/ErrorNotificationService';
import { setShowContextUsageAtom } from '../../../store/atoms/agentMode';
import { settingAtom } from '../../../store/atoms/settingAtomFamily';
import { DEFAULT_SESSION_LIST_APPEARANCE } from '../../../../shared/sessionListAppearance';
const row = (
  id: string,
  parentSessionId: string | null = null,
  extra: Partial<SessionMeta> = {}
): SessionMeta => ({
  id,
  title: id,
  provider: 'claude-code',
  worktreeId: null,
  uncommittedCount: 0,
  createdAt: 1,
  updatedAt: 1,
  workspaceId: '/project',
  sessionType: 'session',
  messageCount: 0,
  childCount: 0,
  isArchived: false,
  isPinned: false,
  parentSessionId,
  ...extra,
});
let rows: SessionMeta[];
let invoke: ReturnType<typeof vi.fn>;
beforeEach(() => {
  initWorkstreamState('/project');
  rows = [
    row('root', null, { childCount: 1 }),
    row('middle', 'root', { childCount: 1 }),
    row('leaf', 'middle'),
    row('target'),
    row('foreign', null, { worktreeId: 'elsewhere' }),
  ];
  store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
  for (const r of rows) {
    store.set(workstreamStateAtom(r.id), { treeExpanded: null });
    store.set(sessionUnreadAtom(r.id), false);
    store.set(sessionProcessingAtom(r.id), false);
  }
  invoke = vi.fn(async (channel: string, ...args: any[]) => {
    if (channel === 'sessions:set-parent') {
      const payload = args[0];
      const old = store.get(sessionRegistryAtom).get(payload.sessionId)!;
      rows = rows.map((r) =>
        r.id === old.id
          ? {
              ...r,
              parentSessionId: payload.newParentId,
              createdBySessionId: payload.restoreManagerId !== undefined ? payload.restoreManagerId : r.createdBySessionId,
            }
          : r
      );
      return {
        success: true,
        previousParentId: old.parentSessionId,
        previousManagerId: old.createdBySessionId,
      };
    }
    if (channel === 'sessions:list') return { success: true, sessions: rows };
    return { success: true };
  });
  window.electronAPI = { invoke } as any;
  store.set(settingAtom('ui.sessionListAppearance'), DEFAULT_SESSION_LIST_APPEARANCE);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});
function tree(sortBy?: 'updated' | 'created') {
  return render(
    <Provider store={store}>
      <SessionTree
        root={rows[0]}
        sessions={rows.slice(1, 3)}
        activeSessionId={null}
        sortBy={sortBy}
        onSessionSelect={vi.fn()}
      />
    </Provider>
  );
}
describe('tree interactions', () => {
  it('reveals active descendants without opening older branches and expires manual expansion after one minute', () => {
    vi.useFakeTimers();
    store.set(sessionUnreadAtom('leaf'), true);
    store.set(sessionProcessingAtom('leaf'), true);
    tree('updated');
    expect(screen.queryByRole('button', { name: /^Show \d+ older/ })).toBeNull();
    screen.getByText('leaf');
    act(() => store.set(sessionProcessingAtom('leaf'), false));
    expect(screen.queryByText('leaf')).toBeNull();
    expect(screen.getByLabelText('2 child sessions').textContent).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    expect(screen.getByLabelText('1 child session').textContent).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Expand middle' }));
    screen.getByText('leaf');
    act(() => vi.advanceTimersByTime(59_999));
    screen.getByText('leaf');
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('leaf')).toBeNull();
  });

  it('keeps regular sidebar rows in creation order as three sessions start and finish', () => {
    const sessions = [
      row('first', null, { createdAt: 1 }),
      row('second', null, { createdAt: 2 }),
      row('third', null, { createdAt: 3 }),
    ];
    const trees = [{ key: 'sidebar', rows: sessions }];
    const { result } = renderHook(() => useVisibleSessionTreeRows(trees, null, '/project'), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const visibleIds = () => result.current.get('sidebar')?.map(({ node }) => node.session.id);
    expect(visibleIds()).toEqual(['third', 'second', 'first']);
    for (const [index, session] of sessions.entries()) {
      act(() => {
        store.set(sessionProcessingAtom(session.id), true);
        const registry = new Map(store.get(sessionRegistryAtom));
        registry.set(session.id, { ...session, updatedAt: 100 + index });
        store.set(sessionRegistryAtom, registry);
      });
      expect(visibleIds()).toEqual(['third', 'second', 'first']);
    }
    for (const session of sessions) {
      act(() => store.set(sessionProcessingAtom(session.id), false));
      expect(visibleIds()).toEqual(['third', 'second', 'first']);
    }
  });

  it('opens the ancestors of a title match during search without saving it, and its chevron still collapses', () => {
    store.set(workstreamStateAtom('root'), { treeExpanded: false });
    tree();
    expect(screen.queryByText('leaf')).toBeNull();
    act(() => store.set(sessionTreeSearchExpandAtom, new Map([['root', true], ['middle', true]])));
    expect(screen.queryByText('leaf')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse root' }));
    expect(screen.queryByText('middle')).toBeNull();
    expect(store.get(workstreamStateAtom('root')).treeExpanded).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    expect(screen.queryByText('leaf')).not.toBeNull();
    act(() => store.set(sessionTreeSearchExpandAtom, new Map()));
    expect(screen.queryByText('middle')).toBeNull();
    expect(store.get(workstreamStateAtom('root')).treeExpanded).toBe(false);
  });
  it('keeps an empty workstream distinct from an ordinary session when its children disappear', () => {
    store.set(settingAtom('ui.sessionListAppearance'), { ...DEFAULT_SESSION_LIST_APPEARANCE, showParentIcon: true });
    const wrapper = row('workstream', null, { sessionType: 'workstream' });
    const child = row('child', 'workstream');
    const sibling = row('sibling', 'workstream');
    const onSelect = vi.fn();
    const onArchive = vi.fn();
    store.set(sessionRegistryAtom, new Map([wrapper, child, sibling].map(r => [r.id, r])));
    const view = render(<Provider store={store}><SessionTree root={wrapper} sessions={[child, sibling]}
      activeSessionId={null} onSessionSelect={onSelect} onSessionArchive={onArchive} /></Provider>);
    view.rerender(<Provider store={store}><SessionTree root={wrapper} sessions={[]}
      activeSessionId={null} onSessionSelect={onSelect} onSessionArchive={onArchive} /></Provider>);
    const header = screen.getByText('workstream').closest('.session-list-item')!;
    expect(header.getAttribute('data-session-type')).toBe('workstream');
    expect(header.querySelector('.session-list-item-icon [data-icon="folder"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Expand workstream' })).toBeNull();
    fireEvent.click(header);
    expect(onSelect).toHaveBeenCalledWith('workstream', expect.anything());
    fireEvent.contextMenu(header);
    fireEvent.click(screen.getByRole('button', { name: 'Archive Workstream' }));
    expect(onArchive).toHaveBeenCalledWith('workstream');
    expect(store.get(sessionRegistryAtom).get('workstream')?.sessionType).toBe('workstream');
    view.unmount();
    render(<Provider store={store}><SessionTree root={row('ordinary')} sessions={[]}
      activeSessionId={null} onSessionSelect={onSelect} /></Provider>);
    const ordinary = screen.getByText('ordinary').closest('.session-list-item')!;
    expect(ordinary.getAttribute('data-session-type')).toBe('session');
    expect(ordinary.querySelector('.workstream-icon')).toBeNull();
  });

  it('names a session with children a Session and keeps its provider icon; only the container is a Workstream', () => {
    const onArchive = vi.fn();
    tree();
    cleanup();
    render(<Provider store={store}><SessionTree root={rows[0]} sessions={rows.slice(1, 3)}
      activeSessionId={null} onSessionSelect={vi.fn()} onSessionArchive={onArchive} /></Provider>);
    const parent = screen.getByText('root').closest('.session-list-item')!;
    expect(parent.querySelector('[data-icon="folder"], [data-icon="folder_open"]')).toBeNull();
    fireEvent.contextMenu(parent);
    fireEvent.click(screen.getByRole('button', { name: 'Archive Session' }));
    expect(onArchive).toHaveBeenCalledWith('root');
  });

  it('moves a multi-selection into a workstream picked from the context menu, or into a new one', async () => {
    rows = [
      row('a'), row('b'),
      row('ws', null, { sessionType: 'workstream', userWorkstream: true }),
      row('plain'),
      row('tree-only', null, { worktreeId: 'wt' }),
    ];
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    invoke.mockImplementation(async (channel: string, payload?: any) => {
      if (channel === 'sessions:create') {
        rows = [...rows, row(payload.session.id, null, { sessionType: payload.session.sessionType, title: payload.session.title, userWorkstream: payload.session.metadata?.userWorkstream })];
        return { success: true, id: payload.session.id };
      }
      if (channel === 'sessions:set-parent') {
        rows = rows.map((r) => (r.id === payload.sessionId ? { ...r, parentSessionId: payload.newParentId } : r));
        return { success: true, previousParentId: null, previousManagerId: null };
      }
      if (channel === 'sessions:list') return { success: true, sessions: rows };
      return { success: true };
    });
    const view = render(<Provider store={store}><SessionTree root={rows[0]} sessions={[]} activeSessionId={null}
      onSessionSelect={vi.fn()} selectedSessionIds={new Set(['a', 'b'])} /></Provider>);
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Session: a,/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 sessions to workstream...' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['New workstream...', 'ws']);
    fireEvent.click(screen.getByRole('option', { name: 'ws' }));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('b')?.parentSessionId).toBe('ws'));
    expect(store.get(sessionRegistryAtom).get('a')?.parentSessionId).toBe('ws');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:set-parent').map(([, p]) => p.restoreManagerId)).toEqual([undefined, undefined]);

    view.unmount();
    render(<Provider store={store}><SessionTree root={store.get(sessionRegistryAtom).get('plain')} sessions={[]}
      activeSessionId={null} onSessionSelect={vi.fn()} /></Provider>);
    fireEvent.contextMenu(screen.getByText('plain').closest('.session-list-item')!);
    fireEvent.click(screen.getByRole('button', { name: 'Move to workstream...' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search workstreams' }), { target: { value: 'Release' } });
    fireEvent.click(screen.getByRole('option', { name: 'New workstream "Release"' }));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('plain')?.parentSessionId).toBeTruthy());
    const created = store.get(sessionRegistryAtom).get(store.get(sessionRegistryAtom).get('plain')!.parentSessionId!)!;
    expect(created).toMatchObject({ title: 'Release', sessionType: 'workstream', userWorkstream: true });
  });

  it('says so when a new workstream is created but the sessions could not move into it', async () => {
    rows = [row('a'), row('b')];
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    invoke.mockImplementation(async (channel: string, payload?: any) =>
      channel === 'sessions:create' ? { success: true, id: payload.session.id }
        : channel === 'sessions:set-parent' ? (payload.sessionId === 'a' ? { success: true, previousParentId: null, previousManagerId: null } : { success: false, error: 'rejected' })
        : { success: true });
    render(<Provider store={store}><SessionTree root={rows[0]} sessions={[]} activeSessionId={null}
      onSessionSelect={vi.fn()} selectedSessionIds={new Set(['a', 'b'])} /></Provider>);
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Session: a,/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 sessions to workstream...' }));
    fireEvent.click(screen.getByRole('option', { name: 'New workstream...' }));
    await waitFor(() => expect(errorNotificationService.showError).toHaveBeenCalledWith(
      'Some sessions were not moved', expect.stringContaining('1 of 2')));
    expect([...store.get(sessionRegistryAtom).values()].some((r) => r.sessionType === 'workstream')).toBe(true);

    vi.mocked(errorNotificationService.showError).mockClear();
    invoke.mockImplementation(async (channel: string, payload?: any) =>
      channel === 'sessions:create' ? { success: true, id: payload.session.id }
        : channel === 'sessions:set-parent' ? { success: false, error: 'rejected' } : { success: true });
    fireEvent.contextMenu(screen.getByRole('button', { name: /^Session: a,/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 sessions to workstream...' }));
    fireEvent.click(screen.getByRole('option', { name: 'New workstream...' }));
    await waitFor(() => expect(errorNotificationService.showError).toHaveBeenCalledWith(
      'Sessions not moved', expect.stringContaining('is empty')));
  });

  it('highlights the selected empty workstream although it is never the active session', () => {
    const ws = row('ws', null, { sessionType: 'workstream', userWorkstream: true });
    store.set(sessionRegistryAtom, new Map([[ws.id, ws]]));
    store.set(setSelectedWorkstreamAtom, { workspacePath: '/project', selection: { type: 'workstream', id: 'ws' } });
    render(<Provider store={store}><SessionTree root={ws} sessions={[]} activeSessionId={null}
      projectPath="/project" onSessionSelect={vi.fn()} /></Provider>);
    const header = screen.getByText('ws').closest('.session-list-item')!;
    expect(header.getAttribute('data-session-type')).toBe('workstream');
    expect(header.classList.contains('active')).toBe(true);
  });

  it('opens the title editor on a newly created workstream and saves the typed name', () => {
    const ws = row('ws', null, { sessionType: 'workstream', userWorkstream: true, title: 'New Workstream' });
    store.set(sessionRegistryAtom, new Map([[ws.id, ws]]));
    const onRename = vi.fn();
    act(() => store.set(pendingSessionRenameAtom, 'ws'));
    render(<Provider store={store}><SessionTree root={ws} sessions={[]} activeSessionId={null}
      onSessionSelect={vi.fn()} onSessionRename={onRename} /></Provider>);
    const input = screen.getByDisplayValue('New Workstream');
    expect(store.get(pendingSessionRenameAtom)).toBeNull();
    fireEvent.change(input, { target: { value: 'Release' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('ws', 'Release');
  });

  it('starts a session inside the empty workstream from its empty state', async () => {
    const ws = row('ws', null, { sessionType: 'workstream', userWorkstream: true });
    store.set(sessionRegistryAtom, new Map([[ws.id, ws]]));
    store.set(activeWorkspacePathAtom, '/project');
    store.set(setSelectedWorkstreamAtom, { workspacePath: '/project', selection: { type: 'workstream', id: 'ws' } });
    invoke.mockImplementation(async (channel: string, payload?: any) =>
      channel === 'sessions:create' ? { success: true, id: payload.session.id }
        : channel === 'sessions:list-children' ? { success: true, children: [] } : { success: true });
    render(<Provider store={store}><WorkstreamEmptyState workstreamId="ws" /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'New session in this workstream' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create',
      expect.objectContaining({ session: expect.objectContaining({ parentSessionId: 'ws' }) })));
    expect(store.get(selectedWorkstreamAtom('/project'))).toEqual({ type: 'workstream', id: 'ws' });
  });

  it('accepts a session dropped onto an empty workstream row', async () => {
    rows = [row('ws', null, { sessionType: 'workstream', userWorkstream: true }), row('loose')];
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    render(<Provider store={store}>
      <SessionTree root={rows[0]} sessions={[]} activeSessionId={null} onSessionSelect={vi.fn()} />
      <SessionTree root={rows[1]} sessions={[]} activeSessionId={null} onSessionSelect={vi.fn()} />
    </Provider>);
    const payload = new Map<string, string>();
    const dataTransfer = { types: ['application/x-nimbalyst-session'], setData: (k: string, v: string) => payload.set(k, v),
      getData: (k: string) => payload.get(k), dropEffect: 'move', effectAllowed: 'move' };
    const fire = (title: string, name: string) => {
      const element = screen.getByText(title).closest('.session-list-item')! as HTMLElement;
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 40 } as DOMRect);
      const event = new MouseEvent(name, { bubbles: true, cancelable: true, clientY: 20 });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(element, event);
    };
    fire('loose', 'dragstart');
    fire('ws', 'dragover');
    expect(dataTransfer.dropEffect).toBe('move');
    screen.getByText('into ws');
    fire('ws', 'drop');
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:set-parent',
      expect.objectContaining({ sessionId: 'loose', newParentId: 'ws' })));
  });

  it('flattens each tree to one entry per visible row so a virtual list never holds a whole tree', () => {
    const trees = [{ key: 'root', rows: rows.slice(0, 3) }];
    const { result } = renderHook(() => useVisibleSessionTreeRows(trees, null, '/project'), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const visible = () => result.current.get('root')!.map((r) => [r.node.session.id, r.node.depth - r.baseDepth]);
    expect(visible()).toEqual([['root', 0]]);
    act(() => store.set(sessionProcessingAtom('leaf'), true));
    expect(visible()).toEqual([['root', 0]]);
    act(() => store.set(sessionProcessingAtom('leaf'), false));
    act(() => {
      store.set(workstreamStateAtom('root'), { treeExpanded: true });
      store.set(workstreamStateAtom('middle'), { treeExpanded: true });
    });
    expect(visible()).toEqual([['root', 0], ['middle', 1], ['leaf', 2]]);
    act(() => store.set(workstreamStateAtom('middle'), { treeExpanded: false }));
    expect(visible()).toEqual([['root', 0], ['middle', 1]]);
  });

  it('collapse all and expand all set every parent without treating unread children as active work', () => {
    const trees = [{ key: 'root', rows: rows.slice(0, 3) }];
    const parents = ['root', 'middle'];
    act(() => store.set(sessionUnreadAtom('leaf'), true));
    const { result } = renderHook(() => useVisibleSessionTreeRows(trees, null, '/project'), {
      wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    });
    const ids = () => result.current.get('root')!.map((r) => r.node.session.id);
    expect(ids()).toEqual(['root']);
    act(() => store.set(setTreeExpandedForAtom, { ids: parents, expanded: false }));
    expect(ids()).toEqual(['root']);
    act(() => store.set(setTreeExpandedForAtom, { ids: [...parents, 'root'], expanded: true }));
    expect(ids()).toEqual(['root', 'middle', 'leaf']);
    expect(store.get(workstreamStateAtom('middle')).treeExpanded).toBe(true);
    expect(store.get(workstreamStateAtom('target')).treeExpanded).toBeNull();
  });

  it.each([false, true])('pins and unpins a merged header using the wrapper placement identity (pinned=%s)', (isPinned) => {
    const wrapper = row('wrapper', null, {sessionType: 'workstream', childCount: 1, isPinned});
    const child = row('child', 'wrapper', {isPinned: !isPinned});
    store.set(sessionRegistryAtom, new Map([wrapper, child].map(r => [r.id, r])));
    const onPin = vi.fn((id: string, pinned: boolean) => {
      const registry = new Map(store.get(sessionRegistryAtom));
      registry.set(id, {...registry.get(id)!, isPinned: pinned});
      store.set(sessionRegistryAtom, registry);
    });
    render(<Provider store={store}><SessionTree root={wrapper} sessions={[child]}
      activeSessionId={null} onSessionSelect={vi.fn()} onSessionPinToggle={onPin} /></Provider>);
    const header = screen.getByText('child').closest('.session-list-item')!;
    expect(header.classList.contains('pinned')).toBe(isPinned);
    fireEvent.contextMenu(header);
    fireEvent.click(screen.getByRole('button', {name: isPinned ? 'Unpin' : 'Pin'}));
    expect(onPin).toHaveBeenCalledWith('wrapper', !isPinned);
    expect(store.get(sessionRegistryAtom).get('wrapper')?.isPinned).toBe(!isPinned);
    expect(header.classList.contains('pinned')).toBe(!isPinned);
    expect(store.get(sessionRegistryAtom).get('child')?.isPinned).toBe(!isPinned);
  });

  it('keeps children collapsed across activity changes and when the workspace reopens', async () => {
    act(() => store.set(sessionUnreadAtom('leaf'), true));
    const view = tree();
    expect(screen.queryByText('leaf')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand middle' }));
    screen.getByText('leaf');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse middle' }));
    expect(screen.queryByText('leaf')).toBeNull();
    act(() => store.set(sessionProcessingAtom('leaf'), true));
    expect(screen.queryByText('leaf')).toBeNull();
    expect(screen.getAllByLabelText('1 running chats')).toHaveLength(2);
    act(() => store.set(sessionProcessingAtom('leaf'), false));
    expect(screen.queryByText('leaf')).toBeNull();
    view.unmount();
    const saved = { workstreamStates: { middle: { treeExpanded: false }, root: { treeExpanded: true } } };
    invoke.mockResolvedValueOnce(saved);
    await act(() => loadWorkstreamStates('/project'));
    tree();
    expect(screen.queryByText('leaf')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand middle' }));
    screen.getByText('leaf');
  });
  it('reveals search results without changing manual expansion preferences', () => {
    const view = render(<Provider store={store}><SessionTree root={rows[0]} sessions={rows.slice(1, 3)} activeSessionId={null} revealMatches onSessionSelect={vi.fn()} /></Provider>);
    screen.getByText('leaf');
    expect(store.get(workstreamStateAtom('middle')).treeExpanded).not.toBe(true);
    view.rerender(<Provider store={store}><SessionTree root={rows[0]} sessions={rows.slice(1, 3)} activeSessionId={null} onSessionSelect={vi.fn()} /></Provider>);
    expect(screen.queryByText('leaf')).toBeNull();
  });
  it('extends the inactivity timeout when interacting with a child', () => {
    vi.useFakeTimers();
    const select = vi.fn();
    render(<Provider store={store}><SessionTree root={rows[0]} sessions={rows.slice(1, 3)} activeSessionId={null} onSessionSelect={select} /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand middle' }));
    act(() => vi.advanceTimersByTime(30_000));
    fireEvent.pointerEnter(screen.getByText('leaf').closest('.session-tree-row')!);
    expect(select).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(59_999));
    screen.getByText('leaf');
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText('leaf')).toBeNull();
  });
  it('reveals full child metadata on hover without expanding the row or navigating', async () => {
    const leaf: SessionMeta = { ...rows[2], provider: 'openai-codex', model: 'openai-codex:gpt-6.1-sol', phase: 'validating', contextUsage: { tokens: 1000, contextWindow: 100000 }, workSummary: { scope: 'Session navigation and context visibility', remaining: 'Install and review the local build.', attention: 'review', areas: ['Navigation'], state: 'ready', coverage: 'complete', updatedAt: 100, throughMessageId: 12 } };
    store.set(sessionRegistryAtom, new Map([...rows.slice(0, 2), leaf].map(row => [row.id, row])));
    store.set(setShowContextUsageAtom, true);
    const select = vi.fn();
    render(<Provider store={store}><SessionTree root={rows[0]} sessions={rows.slice(1, 3)} activeSessionId={null} onSessionSelect={select} /></Provider>);
    fireEvent.click(screen.getByRole('button', { name: 'Expand root' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand middle' }));
    const child = screen.getByText('leaf').closest('.session-list-item')!;
    expect(child.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('1');
    expect(child.textContent).toContain('gpt-6.1-sol');
    expect(child.textContent).toContain('Session navigation and context visibility');
    expect(child.textContent).not.toContain('Install and review the local build.');
    expect(child.querySelector('.session-list-item-phase')).toBeNull();
    expect(child.querySelector('details')).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Details for leaf' })).toBeNull();
    const title = child.querySelector('.session-list-item-title')!;
    Object.defineProperties(title, { clientWidth: { configurable: true, value: 10 }, scrollWidth: { configurable: true, value: 100 } });
    fireEvent.mouseEnter(child);
    fireEvent.mouseEnter(title);
    expect(screen.getByRole('tooltip').textContent).toBe('leaf');
    const details = await screen.findByRole('dialog', { name: 'Details for leaf' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(details.textContent).toContain('Model: gpt-6.1-sol');
    expect(details.textContent).toContain('Phase: validating');
    expect(details.textContent).toContain('AI summary');
    expect(details.textContent).toContain('Install and review the local build.');
    expect(details.textContent).toContain('through message 12');
    expect(child.contains(details)).toBe(false);
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(child, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Details for leaf' })).toBeNull());
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => store.set(setShowContextUsageAtom, false));
  });
  it('shows hover details to keyboard users and dismisses them with Escape', async () => {
    const select = vi.fn();
    render(<Provider store={store}><SessionTree sessions={[rows[3]]} activeSessionId={null} onSessionSelect={select} /></Provider>);
    const chat = screen.getByRole('button', { name: /^Session: target,/ });
    act(() => chat.focus());
    await screen.findByRole('dialog', { name: 'Details for target' });
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(chat, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Details for target' })).toBeNull());
  });
  it('filters invalid parents and accepts a searched parent with the keyboard', async () => {
    const move = vi.fn().mockResolvedValue(true);
    const close = vi.fn();
    render(
      <Provider store={store}>
        <SessionMovePicker sessionId="root" onMove={move} onClose={close} />
      </Provider>
    );
    const input = screen.getByRole('textbox', { name: 'Search parent sessions' });
    fireEvent.change(input, { target: { value: 'leaf' } });
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.change(input, { target: { value: 'target' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(move).toHaveBeenCalledWith('target'));
    expect(close).toHaveBeenCalledOnce();
  });
  it('moves a subtree without converting the target and Undo restores its former manager', async () => {
    rows = rows.map((r) => (r.id === 'middle' ? { ...r, createdBySessionId: 'root' } : r));
    store.set(sessionRegistryAtom, new Map(rows.map((r) => [r.id, r])));
    function Move() {
      const { move } = useSessionTreeMove('middle', '/project');
      return <button onClick={() => void move('middle', 'target')}>Move</button>;
    }
    render(
      <Provider store={store}>
        <Move />
      </Provider>
    );
    fireEvent.click(screen.getByText('Move'));
    await waitFor(() => expect(errorNotificationService.showInfo).toHaveBeenCalledOnce());
    expect(store.get(sessionRegistryAtom).get('middle')?.parentSessionId).toBe('target');
    expect(store.get(sessionRegistryAtom).get('leaf')?.parentSessionId).toBe('middle');
    // A move never makes the new parent a manager; the old one is no longer an ancestor.
    expect(store.get(sessionRegistryAtom).get('middle')?.createdBySessionId).toBeNull();
    const options = vi.mocked(errorNotificationService.showInfo).mock.calls[0][2];
    await act(async () => options?.action?.onClick());
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('middle')?.parentSessionId).toBe('root'));
    expect(invoke).toHaveBeenCalledWith(
      'sessions:set-parent',
      expect.objectContaining({ newParentId: 'root', restoreManagerId: 'root' })
    );
    expect(invoke.mock.calls.some(([channel]) => channel === 'sessions:create')).toBe(false);
  });
  it('a bulk move invalidates an earlier single-move Undo', async () => {
    function Move() {
      const { move, moveMany } = useSessionTreeMove('target', '/project');
      return <>
        <button onClick={() => void move('target', 'root')}>Single</button>
        <button onClick={() => void moveMany(['target', 'leaf'], 'middle')}>Bulk</button>
      </>;
    }
    render(<Provider store={store}><Move /></Provider>);
    fireEvent.click(screen.getByText('Single'));
    await waitFor(() => expect(errorNotificationService.showInfo).toHaveBeenCalledOnce());
    const undo = vi.mocked(errorNotificationService.showInfo).mock.calls[0][2]!.action!.onClick;
    fireEvent.click(screen.getByText('Bulk'));
    await waitFor(() => expect(store.get(sessionRegistryAtom).get('target')?.parentSessionId).toBe('middle'));
    const moves = () => invoke.mock.calls.filter(([channel]) => channel === 'sessions:set-parent').length;
    const before = moves();
    await act(async () => undo());
    expect(moves()).toBe(before);
    expect(store.get(sessionRegistryAtom).get('target')?.parentSessionId).toBe('middle');
  });
  it('rejects descendant and foreign-project drops, and dropping between rows adopts their parent', async () => {
    store.set(sessionRegistryAtom, new Map([...store.get(sessionRegistryAtom)].map(([id, row]) =>
      [id, id === 'foreign' ? { ...row, workspaceId: '/other-project' } : row])));
    function DragRow({ id }: { id: string }) {
      const drag = useSessionTreeMove(id, '/project');
      return (
        <div
          data-testid={`drag-${id}`}
          draggable
          onDragStart={drag.onDragStart}
          onDragOver={drag.onDragOver}
          onDrop={drag.onDrop}
        >
          {id}
        </div>
      );
    }
    render(
      <Provider store={store}>
        <DragRow id="middle" />
        <DragRow id="leaf" />
        <DragRow id="target" />
        <DragRow id="foreign" />
      </Provider>
    );
    const payload = new Map<string, string>();
    const dataTransfer = {
      types: ['application/x-nimbalyst-session'],
      setData: (key: string, value: string) => payload.set(key, value),
      getData: (key: string) => payload.get(key),
      dropEffect: 'move',
      effectAllowed: 'move',
    };
    const dragEvent = (id: string, name: string, y = 20) => {
      const element = screen.getByTestId(`drag-${id}`);
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 40 } as DOMRect);
      const event = new MouseEvent(name, { bubbles: true, cancelable: true, clientY: y });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      fireEvent(element, event);
    };
    dragEvent('middle', 'dragstart');
    dragEvent('leaf', 'dragover');
    expect(dataTransfer.dropEffect).toBe('none');
    dragEvent('foreign', 'dragover');
    expect(dataTransfer.dropEffect).toBe('none');
    expect(invoke.mock.calls.some(([channel]) => channel === 'sessions:set-parent')).toBe(false);
    dragEvent('target', 'dragstart');
    dragEvent('leaf', 'dragover', 1);
    expect(dataTransfer.dropEffect).toBe('move');
    dragEvent('leaf', 'drop', 1);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        'sessions:set-parent',
        expect.objectContaining({ sessionId: 'target', newParentId: 'middle' })
      )
    );
  });

  it('keeps AWM workstream rows compact and expandable in both desktop and browserHost modes', async () => {
    const awmRoot = row('awm-root', null, {
      title: 'AWM AIF-869',
      sessionType: 'workstream',
      ownerExtensionId: 'com.marius.awm',
      childCount: 1,
      workSummary: {
        scope: 'Should stay hidden inline on compact AWM rows',
        remaining: 'Next step',
        attention: 'next',
        areas: [],
        updatedAt: 2,
        throughMessageId: 1,
        state: 'ready',
        coverage: 'complete',
      },
    });
    const awmStep = row('awm-step-1', 'awm-root', {
      title: 'Plan AIF-869',
      ownerExtensionId: 'com.marius.awm',
      worktreeId: 'wt-awm',
    });
    const normalAwmDiscussion = row('normal-chat', null, {
      title: 'AWM tasks status review',
      sessionType: 'session',
      workSummary: {
        scope: 'Visible scope on normal session',
        remaining: 'Review the normal session',
        attention: 'next',
        areas: [],
        updatedAt: 2,
        throughMessageId: 1,
        state: 'ready',
        coverage: 'complete',
      },
    });
    const all = [awmRoot, awmStep, normalAwmDiscussion];
    store.set(sessionRegistryAtom, new Map(all.map((r) => [r.id, r])));
    store.set(settingAtom('ui.sessionListAppearance'), { ...DEFAULT_SESSION_LIST_APPEARANCE, olderChildren: 3 });
    store.set(sessionProcessingAtom('awm-step-1'), true);

    // Simulate browserHost: workstream persistence is uninitialized and disabled.
    initWorkstreamState('');
    store.set(persistSessionHistoryLayoutAtom, false);

    const onSelect = vi.fn();
    try {
      render(
        <Provider store={store}>
          <SessionTree sessions={all} activeSessionId={null} projectPath="/project" onSessionSelect={onSelect} />
        </Provider>,
      );

      // Single-child AWM container is preserved (not merged into awm-step-1) and starts collapsed
      // despite olderChildren=3 and background processing on awm-step-1.
      const awmItem = document.getElementById('session-list-item-awm-root')!;
      expect(awmItem.getAttribute('data-awm')).toBe('true');
      expect(screen.queryByText('Should stay hidden inline on compact AWM rows')).toBeNull();
      expect(screen.queryByText('Plan AIF-869')).toBeNull();

      // Ordinary user session starting with "AWM " keeps its normal non-AWM row and summary.
      const normalItem = document.getElementById('session-list-item-normal-chat')!;
      expect(normalItem.getAttribute('data-awm')).toBeNull();
      expect(screen.getByText('Visible scope on normal session')).not.toBeNull();
      expect(screen.queryByText('Review the normal session')).toBeNull();
      await act(async () => {
        await store.set(settingAtom('ui.sessionListAppearance'), {
          ...DEFAULT_SESSION_LIST_APPEARANCE, olderChildren: 3, showRemaining: true,
        });
      });
      expect(screen.getByText('Review the normal session')).not.toBeNull();

      // Plain click on the compact AWM container expands it in browserHost without throwing or opening an empty container.
      fireEvent.click(awmItem);
      expect(onSelect).not.toHaveBeenCalled();
      expect(screen.getByText('Plan AIF-869')).not.toBeNull();
      expect(document.getElementById('session-list-item-awm-step-1')!.getAttribute('data-awm')).toBe('true');

      // Clicking an expanded AWM child selects that child session; modifier-click on container still selects container.
      fireEvent.click(screen.getByText('Plan AIF-869'));
      expect(onSelect).toHaveBeenCalledWith('awm-step-1', expect.anything());
      fireEvent.click(awmItem, { metaKey: true });
      expect(onSelect).toHaveBeenCalledWith('awm-root', expect.objectContaining({ metaKey: true }));

      // Chevron collapses again without desktop persistence calls.
      fireEvent.click(screen.getByRole('button', { name: 'Collapse AWM AIF-869' }));
      expect(screen.queryByText('Plan AIF-869')).toBeNull();
      expect(invoke.mock.calls.some(([channel]) => channel === 'workspace:set-workstream-state')).toBe(false);
    } finally {
      store.set(persistSessionHistoryLayoutAtom, true);
      initWorkstreamState('/project');
    }
  });
});
