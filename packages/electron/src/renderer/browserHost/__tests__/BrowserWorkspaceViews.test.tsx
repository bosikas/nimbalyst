import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BrowserHostPanel } from '../../../shared/browserHost';
import { PhoneWorkspace } from '../PhoneWorkspace';
import { BrowserWorkspaceViews } from '../BrowserExtensions';
import '../BrowserRailStatus'; // Preload the lazy desktop chunk for these sign-in tests.

vi.mock('../BrowserPanel', () => ({
  BrowserPanel: ({ panel, openSession, openFile, browserItem, openPanel }: {
    openPanel: (id: string, item?: string) => void;
    browserItem?: { key: string; select: (key: string) => void };
    panel: BrowserHostPanel; openSession: (id: string) => void; openFile: (path: string) => void;
  }) => (
    <section aria-label={panel.title}>
      {panel.id === 'awm' && <>
        <button onClick={() => openPanel('aifredas-backlog', 'AIF-123')}>Open ticket</button>
        <button onClick={() => openPanel('aifredas-backlog', 'AIF-123?other')}>Invalid key</button>
      </>}
      {browserItem && <button type="button" onClick={() => browserItem.select('AIF-9998')}>Issue {browserItem.key}</button>}
      <button type="button" onClick={() => openSession('linked-session')}>Open linked session</button>
      <button type="button" onClick={() => openFile('outputs/SPEC.md')}>Open linked file</button>
    </section>
  ),
}));

it('signs in from the Gemini bubble and refreshes the account usage', async () => {
  const usageWindow = { utilization: 0, resetsAt: null };
  const quota = { fiveHour: usageWindow, sevenDay: usageWindow, lastUpdated: 1 };
  const request = vi.fn(async (path: string) => {
    if (path === '/extensions') return Response.json([]);
    if (path === '/antigravity-login') return Response.json({
      id: 'login-1', url: 'https://accounts.google.com/o/oauth2/auth?state=test',
    });
    if (path === '/antigravity-login/complete') return Response.json({ success: true });
    return Response.json({
      claude: null, codex: null, vibe: null, opencode: null, badges: {},
      gemini: path.includes('?refresh=gemini') ? quota : {
        ...quota, error: 'Please sign in to view account usage.',
      },
    });
  });
  render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
    openSession={vi.fn()} onOpenFile={vi.fn()}><p>Sessions</p></BrowserWorkspaceViews>);
  fireEvent.click(await screen.findByRole('button', { name: 'Gemini Usage' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Google' }));
  expect((await screen.findByRole('link', { name: 'Open Google sign-in' })).getAttribute('href'))
    .toBe('https://accounts.google.com/o/oauth2/auth?state=test');
  fireEvent.change(screen.getByLabelText('Google authorization code or callback URL'), { target: { value: 'sample-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'Complete sign-in' }));
  await screen.findByText('Signed in to Google.');
  expect(request).toHaveBeenCalledWith('/antigravity-login/complete', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ id: 'login-1', code: 'sample-code' }),
  }));
  expect(request).toHaveBeenCalledWith('/rail-status?refresh=gemini', expect.anything());
});

it('opens an extension from the PC header and returns to Sessions from a panel link', async () => {
  const openSession = vi.fn();
  const openFile = vi.fn();
  const request = vi.fn(async (path: string) => path.startsWith('/rail-status') ? Response.json({
    claude: null, codex: null, gemini: null, opencode: null,
    vibe: { utilization: 23, resetsAt: null },
    badges: { 'runtime.runtime': { count: 7, tone: 'warning' } },
  }) : Response.json([
    {
      id: 'runtime', name: 'Runtime', version: '1.0.0', enabled: true,
      panels: [{ id: 'runtime', title: 'Runtime', icon: 'dns', order: 59 }],
    },
    {
      id: 'com.marius.backlog', name: 'Backlog', version: '1.0.0', enabled: true,
      panels: [{ id: 'aifredas-backlog', title: 'Backlog', icon: 'checklist', order: 56 }],
    },
  ]));
  render(
    <BrowserWorkspaceViews request={request} pdf={null} pdfName={null}
      workspacePath="/workspace" openSession={openSession} onOpenFile={openFile}>
      <h2>Session transcript</h2>
    </BrowserWorkspaceViews>,
  );
  const rail = within(screen.getByRole('navigation', { name: 'Workspace views' }));
  const backlog = await rail.findByRole('button', { name: 'Backlog' });
  fireEvent.click(rail.getByRole('button', { name: 'Tools' }));
  const runtime = rail.getByRole('button', { name: 'Runtime' });
  expect((await within(runtime).findByText('7')).getAttribute('data-tone')).toBe('warning');
  const vibe = rail.getByRole('button', { name: 'Mistral Vibe Usage' });
  expect(await within(vibe).findByText('23%')).toBeTruthy();
  fireEvent.click(vibe);
  expect(await screen.findByText('23% of the monthly allowance used')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
  expect(request).toHaveBeenCalledWith('/rail-status?refresh=vibe', expect.anything());
  fireEvent.click(vibe);
  const icons = rail.getAllByRole('button');
  expect(icons.indexOf(backlog)).toBeLessThan(icons.indexOf(runtime));
  fireEvent.click(backlog);
  expect(backlog.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('heading', { name: 'Session transcript' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open linked file' }));
  expect(openFile).toHaveBeenCalledWith('/workspace/outputs/SPEC.md');
  expect(backlog.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(within(screen.getByRole('region', { name: 'Backlog' })).getByRole('button', { name: 'Open linked session' }));
  expect(openSession).toHaveBeenCalledWith('linked-session');
  expect(rail.getByRole('button', { name: 'Sessions' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('heading', { name: 'Session transcript' }).textContent).toBe('Session transcript');
});


it('lets the user sign in to OpenCode Go from the browser OpenCode usage bubble', async () => {
  const goQuota = {
    rolling: { utilization: 34, resetsAt: '2026-12-15T12:00:00.000Z', status: 'ok' },
    weekly: { utilization: 21, resetsAt: '2026-12-21T00:00:00.000Z', status: 'ok' },
    monthly: { utilization: 15, resetsAt: '2027-01-01T00:00:00.000Z', status: 'ok' },
    limitsAvailable: true,
    available: true,
    lastUpdated: Date.now(),
  };
  let signedIn = false;
  const request = vi.fn(async (path: string) => {
    if (path === '/extensions') return Response.json([]);
    if (path === '/opencode-login/apikey') {
      signedIn = true;
      return Response.json({ success: true });
    }
    return Response.json({
      claude: null, codex: null, gemini: null, vibe: null, badges: {},
      opencode: signedIn ? goQuota : {
        ...goQuota,
        limitsAvailable: false,
        authRequired: true,
        error: 'Sign in to OpenCode to view Go usage.',
      },
    });
  });

  render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
    openSession={vi.fn()} onOpenFile={vi.fn()}><p>Sessions view</p></BrowserWorkspaceViews>);

  fireEvent.click(await screen.findByRole('button', { name: 'OpenCode Go Usage' }));
  fireEvent.click(screen.getByRole('button', { name: 'Use API key' }));
  fireEvent.change(screen.getByLabelText('OpenCode Go API key'), { target: { value: 'oc-key-123' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
  await screen.findByText('5-hour limit');
  expect(screen.getByTestId('opencode-usage-indicator').textContent).toContain('34%');
  expect(request).toHaveBeenCalledWith('/opencode-login/apikey', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ apiKey: 'oc-key-123' }),
  }));
  expect(request).toHaveBeenCalledWith('/rail-status?refresh=opencode', expect.anything());
});

it('opens Desk first on phones, follows panel links into chat and returns to a searchable list', async () => {
  const size = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => size);
  const openSession = vi.fn();
  const request = vi.fn(async (path: string, init?: RequestInit) => path === '/extensions' ? Response.json([
    { id: 'com.marius.awm', enabled: true, panels: [{ id: 'awm', title: 'AWM' }] },
    { id: 'com.marius.backlog', enabled: true, panels: [{ id: 'aifredas-backlog', title: 'Backlog' }] },
  ]) : path === '/sessions/ask' ? Response.json({ messages: [{ interactivePrompt: {
    promptType: 'permission_request', requestId: 'ask-1', status: 'pending', toolName: 'Bash',
    rawCommand: 'pnpm test', isDestructive: false, warnings: [],
  } }] }) : Response.json({ badges: { 'com.marius.awm.awm': { count: 3, tone: 'warning' } } }));
  const session = {
    id: 'linked-session', title: 'Inbox', model: 'test-model', provider: 'codex', sessionType: 'session' as const,
    createdAt: 1, updatedAt: Date.now(), isArchived: false, isPinned: false, worktreeId: null, workspaceId: '/workspace',
    messageCount: 1, uncommittedCount: 0, parentSessionId: null, childCount: 0, processing: true,
  };
  try {
    render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
      openSession={openSession} onOpenFile={vi.fn()} phoneSessions={{
        history: [session, { ...session, id: 'ask', title: 'Choose', hasPendingInteractivePrompt: true },
          { ...session, id: 'root', sessionType: 'workstream', title: 'AWM run' },
          { ...session, id: 'job', parentSessionId: 'root', title: 'Build job' },
          { ...session, id: 'owned', ownerExtensionId: 'com.marius.awm', title: 'QA worker' },
          { ...session, id: 'old', title: 'Archived', isArchived: true, hasPendingInteractivePrompt: true }],
        render: id => <p>Chat {id}</p>, create: async () => 'new',
      }}><p>Desktop history</p></BrowserWorkspaceViews>);
    await screen.findByRole('region', { name: 'AWM' });
    const nav = within(screen.getByRole('navigation'));
    expect(nav.getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['Desk', 'Sessions', 'Backlog']);
    await nav.findByText('3');
    await nav.findByText('1');
    fireEvent.click(screen.getByRole('button', { name: 'Open linked session' }));
    expect(openSession).toHaveBeenCalledWith('linked-session');
    expect(screen.getByText('Chat linked-session').textContent).toBe('Chat linked-session');
    expect(screen.queryByRole('navigation')).toBeNull();
    act(() => history.back());
    await screen.findByRole('region', { name: 'AWM' });
    act(() => history.forward());
    await screen.findByText('Chat linked-session');
    fireEvent.click(screen.getByRole('button', { name: 'Back to sessions' }));
    expect(screen.getAllByRole('heading').map(h => h.textContent)).toEqual(['Sessions', 'Waiting for you1', 'Running1']);
    expect(screen.queryByText('Archived')).toBeNull();
    expect(screen.queryByText('Build job')).toBeNull();
    expect(screen.queryByText('QA worker')).toBeNull();
    const toggle = screen.getByRole('button', { name: /AWM sessions/ });
    fireEvent.click(toggle);
    expect(screen.getByText('Build job').closest('button')).not.toBeNull();
    fireEvent.click(toggle);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'worker' } });
    expect(screen.getByText('QA worker').closest('button')).not.toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    await screen.findByText('Allow Bash: pnpm test');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Allow' })); });
    expect(request).toHaveBeenCalledWith('/sessions/ask/permission', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ requestId: 'ask-1', decision: 'allow' }),
    }));
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'INBOX' } });
    expect(screen.queryByText('Choose')).toBeNull();
    const list = screen.getByRole('searchbox').closest('.browser-phone-sessions')!;
    list.scrollTop = 137;
    fireEvent.click(screen.getByText('Inbox'));
    expect(screen.queryByRole('searchbox')).toBeNull();
    act(() => history.back());
    expect((await screen.findByRole('searchbox')).closest('.browser-phone-sessions')?.scrollTop).toBe(137);
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('INBOX');
    act(() => history.forward());
    await screen.findByText('Chat linked-session');
    fireEvent.click(screen.getByRole('button', { name: 'Back to sessions' }));
    await screen.findByRole('searchbox');
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await screen.findByText('Chat new');
    fireEvent.click(screen.getByRole('button', { name: 'Back to sessions' }));
    await screen.findByRole('searchbox');
    fireEvent.click(screen.getByRole('button', { name: 'Backlog' }));
    await screen.findByRole('region', { name: 'Backlog' });
    fireEvent.click(screen.getByRole('button', { name: 'Backlog' }));
    act(() => history.back());
    await screen.findByRole('searchbox');
    act(() => history.back());
    await screen.findByRole('region', { name: 'AWM' });
    size.matches = false;
    act(() => { size.dispatchEvent(new Event('change')); });
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    await screen.findByText('Desktop history');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps Sessions available without extensions and reserves destructive permissions for chat', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const request = vi.fn(async (path: string) => {
    if (path === '/extensions') return Response.json([]);
    if (path === '/sessions/caution') return Response.json({ messages: [{ interactivePrompt: {
      promptType: 'permission_request', requestId: 'danger', status: 'pending', toolName: 'Bash',
      rawCommand: 'remove a file', isDestructive: true, warnings: ['Destructive'],
    } }] });
    return Response.json({ badges: {} });
  });
  try {
    await act(async () => {
      render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
        openSession={vi.fn()} onOpenFile={vi.fn()} phoneSessions={{
          history: [{
            id: 'caution', title: 'Review change', sessionType: 'session', provider: 'codex',
            workspaceId: '/workspace', worktreeId: null, parentSessionId: null, childCount: 0,
            createdAt: 1, updatedAt: 1, messageCount: 1, uncommittedCount: 0, isArchived: false,
            isPinned: false, hasPendingInteractivePrompt: true,
          }],
          render: id => <p>Review {id}</p>, create: async () => 'new',
        }}><p>Desktop</p></BrowserWorkspaceViews>);
    });
    expect(request).toHaveBeenCalledWith('/sessions/caution', expect.anything());
    expect(within(screen.getByRole('navigation')).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    fireEvent.click(screen.getByText('Review change'));
    await screen.findByText('Review caution');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('only reads the waiting count before Sessions, then loads older chats and searches all days', async () => {
  const size = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => size);
  const calls: string[] = [];
  const send = async (path: string) => {
    calls.push(path);
    if (path === '/extensions') return Response.json([
      { id: 'com.marius.awm', enabled: true, panels: [{ id: 'awm', title: 'AWM' }] },
    ]);
    if (path === '/rail-status') return Response.json({ badges: {} });
    if (path.endsWith('count=1')) return Response.json({ waiting: 4 });
    const days = new URLSearchParams(path.split('?')[1]).get('days');
    const sessions = ['Current chat', 'Older chat', 'Deep history'].slice(0, days === 'all' ? 3 : Number(days))
      .map(title => ({ id: title, title, updatedAt: Date.now() }));
    return Response.json({ sessions, hasOlder: days !== 'all', waiting: 0 });
  };
  try {
    render(<PhoneWorkspace info={{ workspaceName: 'Test', pdfName: null }} token="test" send={send} disconnect={vi.fn()} />);
    await screen.findByRole('region', { name: 'AWM' });
    await screen.findByText('4');
    expect(calls.filter(p => p.startsWith('/session-history'))).toEqual(['/session-history?view=phone&count=1']);
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }));
    await screen.findByText('Current chat');
    expect(screen.queryByText('Older chat')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    await screen.findByText('Older chat');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'deep' } });
    await screen.findByText('Deep history');
    expect(screen.queryByText('Older chat')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    expect(screen.queryByText('Deep history')).toBeNull();
    await screen.findByRole('button', { name: 'Load older' });
    expect(calls.at(-1)).toContain('days=2');
  } finally { vi.unstubAllGlobals(); }
});

it('keeps the active PC destination, searches sessions and gates Desk on the installed panel', async () => {
  const request = vi.fn(async (path: string) => path === '/extensions' ? Response.json([
    { id: 'com.marius.awm', enabled: true, panels: [{ id: 'awm', title: 'AWM' }] },
    { id: 'com.marius.backlog', enabled: false, panels: [{ id: 'aifredas-backlog', title: 'Backlog' }] },
  ]) : Response.json({ badges: {} }));
  const openSession = vi.fn();
  const session = {
    id: 'first', title: 'Check the release', model: 'test-model', provider: 'codex', sessionType: 'session' as const,
    createdAt: 1, updatedAt: 2, isArchived: false, isPinned: false, worktreeId: null, workspaceId: '/workspace',
    messageCount: 1, uncommittedCount: 0, parentSessionId: null, childCount: 0, hasPendingInteractivePrompt: true,
  };
  render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
    sessionHistory={[session, { ...session, id: 'old', isArchived: true }]}
    openSession={openSession} onOpenFile={vi.fn()}><p>Session list</p></BrowserWorkspaceViews>);
  const nav = within(screen.getByRole('navigation', { name: 'Workspace views' }));
  const desk = await nav.findByRole('button', { name: 'Desk' });
  expect(desk.textContent).toBe('Desk');
  expect(nav.queryByRole('button', { name: 'Backlog' })).toBeNull();
  expect(within(nav.getByRole('button', { name: 'Sessions' })).getByText('1').textContent).toBe('1');
  async function followRoute(button: HTMLElement, hash: string) {
    await act(async () => {
      const changed = new Promise(resolve => window.addEventListener('hashchange', resolve, { once: true }));
      fireEvent.click(button);
      expect(location.hash).toBe(hash);
      await changed;
    });
    expect(button.getAttribute('aria-pressed')).toBe('true');
  }
  const previous = location.href;
  try {
    await followRoute(desk, '#workspace');
    fireEvent.click(desk);
    expect(desk.getAttribute('aria-pressed')).toBe('true');
    await followRoute(nav.getByRole('button', { name: 'Scout' }), '#manager');
    await followRoute(desk, '#workspace');
  } finally {
    history.replaceState(history.state, '', previous);
  }
  const search = nav.getByRole('searchbox', { name: 'Search workspace' });
  fireEvent.change(search, { target: { value: 'release' } });
  expect(nav.getAllByRole('button', { name: session.title })).toHaveLength(1);
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(openSession).toHaveBeenCalledWith('first');
  expect(screen.getByText('Session list').textContent).toBe('Session list');
  fireEvent.click(nav.getByRole('button', { name: 'Tools' }));
  fireEvent.click(nav.getByRole('button', { name: 'Installed extensions' }));
  expect(screen.getByRole('region', { name: 'Installed extensions' }).textContent).toContain('Disabled');
});

it('restores PC list state and Backlog state across panel links, Back and Forward', async () => {
  const request = async (path: string) => path === '/extensions' ? Response.json([
    { id: 'com.marius.backlog', enabled: true, panels: [{ id: 'aifredas-backlog', title: 'Backlog' }] },
  ]) : Response.json({ badges: {} });
  const openSession = vi.fn();
  render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
    openSession={openSession} onOpenFile={vi.fn()}>
    <input aria-label="Filter sessions" />
  </BrowserWorkspaceViews>);
  const backlog = await screen.findByRole('button', { name: 'Backlog' });
  const sessions = screen.getByRole('textbox', { name: 'Filter sessions' });
  fireEvent.change(sessions, { target: { value: 'filters' } });
  fireEvent.click(backlog);
  const list = screen.getByRole('region', { name: 'Backlog' });
  list.scrollTop = 73;
  fireEvent.click(within(list).getByRole('button', { name: 'Open linked session' }));
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('filters');
  fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
  expect((await screen.findByRole('region', { name: 'Backlog' })).scrollTop).toBe(73);
  act(() => history.forward());
  await screen.findByRole('textbox');
  expect(openSession).toHaveBeenLastCalledWith('linked-session');
});

it('opens PC search from the keyboard, dismisses tools and returns focus', async () => {
  const request = async (path: string) => Response.json(path === '/extensions' ? [] : { badges: {} });
  await act(async () => {
    render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
      openSession={vi.fn()} onOpenFile={vi.fn()}><p>Sessions</p></BrowserWorkspaceViews>);
  });
  const tools = screen.getByRole('button', { name: 'Tools' });
  fireEvent.click(tools);
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const search = screen.getByRole('searchbox', { name: 'Search workspace' });
  expect(document.activeElement).toBe(search);
  expect(tools.getAttribute('aria-expanded')).toBe('false');
  fireEvent.change(search, { target: { value: 'auto' } });
  const result = screen.getByRole('button', { name: 'Automations' });
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(result);
  const closeUnderlyingSheet = vi.fn();
  document.addEventListener('keydown', closeUnderlyingSheet);
  try {
    fireEvent.keyDown(result, { key: 'Escape' });
    expect(closeUnderlyingSheet).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener('keydown', closeUnderlyingSheet);
  }
  expect(document.activeElement).toBe(search);
  expect(screen.queryByRole('button', { name: 'Automations' })).toBeNull();
});

it('restores a draft and its underlying chat through Back and Forward without replaying openSession', async () => {
  const request = async (path: string) => Response.json(path === '/extensions' ? [
    { id: 'com.marius.backlog', enabled: true, panels: [{ id: 'aifredas-backlog', title: 'Backlog' }] },
  ] : { badges: {} });
  const open = vi.fn();
  function Workspace() {
    const [draft, setDraft] = React.useState<'development' | null>(null);
    return <BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
      selectedSession="first" draftProfile={draft} onOpenFile={vi.fn()}
      openSession={id => { open(id); setDraft(null); }}
      restoreSession={(_, profile) => setDraft(profile === 'development' ? profile : null)}>
      {draft ? <p>Development draft</p> : <button onClick={() => setDraft('development')}>First chat</button>}
    </BrowserWorkspaceViews>;
  }
  render(<Workspace />);
  fireEvent.click(screen.getByText('First chat'));
  fireEvent.click(await screen.findByRole('button', { name: 'Backlog' }));
  const length = history.length;
  const push = vi.spyOn(history, 'pushState');
  try {
    act(() => history.back());
    await screen.findByText('Development draft');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('aria-pressed')).toBe('true'));
    expect(open).not.toHaveBeenCalled();
    act(() => history.back());
    await screen.findByText('First chat');
    act(() => history.forward());
    await screen.findByText('Development draft');
    act(() => history.forward());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Backlog' }).getAttribute('aria-pressed')).toBe('true'));
    expect(push).not.toHaveBeenCalled();
    expect(history.length).toBe(length);
  } finally { push.mockRestore(); }
});

it('records desktop session and file transitions without adding entries on a refresh', async () => {
  const request = async (path: string) => Response.json(path === '/extensions' ? [
    { id: 'com.marius.backlog', enabled: true, panels: [{ id: 'aifredas-backlog', title: 'Backlog' }] },
  ] : { badges: {} });
  function Workspace() {
    const [session, select] = React.useState('first');
    const [file, openFile] = React.useState<string | null>(null);
    return <>
      <BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
        selectedSession={session} filePath={file} openSession={select} onOpenFile={openFile}>
        <button type="button" onClick={() => select('second')}>Chat {session}</button>
      </BrowserWorkspaceViews>
      {file && <div role="dialog">{file}</div>}
    </>;
  }
  const { rerender } = render(<Workspace />);
  fireEvent.click(screen.getByRole('button', { name: 'Chat first' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Backlog' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open linked file' }));
  expect(screen.getByRole('dialog').textContent).toBe('/workspace/outputs/SPEC.md');
  const length = history.length;
  rerender(<Workspace />);
  expect(history.length).toBe(length);
  act(() => history.back());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('button', { name: 'Backlog' }).getAttribute('aria-pressed')).toBe('true');
  act(() => history.forward());
  await screen.findByRole('dialog');
  act(() => history.go(-2));
  await screen.findByRole('button', { name: 'Chat second' });
  act(() => history.back());
  await screen.findByRole('button', { name: 'Chat first' });
  expect(screen.queryByRole('button', { name: 'Go back' })).toBeNull();
});

it('keeps the PC disconnect action behind the account control and dismisses it on outside clicks', async () => {
  const request = async (path: string) => Response.json(path === '/extensions' ? [] : { badges: {} });
  const disconnect = vi.fn();
  await act(async () => {
    render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
      openSession={vi.fn()} onOpenFile={vi.fn()} connectionControl={<button onClick={disconnect}>Disconnect</button>}>
      <p>Session list</p>
    </BrowserWorkspaceViews>);
  });
  const account = screen.getByRole('button', { name: 'Workspace connection' });
  fireEvent.click(account);
  expect(account.getAttribute('aria-expanded')).toBe('true');
  fireEvent.pointerDown(screen.getByText('Session list'));
  expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
  fireEvent.click(account);
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  expect(disconnect).toHaveBeenCalledTimes(1);
});

function desktopTools(options: { stale?: boolean; killAction?: unknown; enabled?: boolean; itemNavigation?: boolean } = {}) {
  const calls: { path: string; toolName: string; args: Record<string, unknown> }[] = [];
  const desk = {
    kill: { on: false }, configRev: 4, pump: { ready: true },
    launches: { observed: 5, ceiling: 18 }, tokens: { observed: 1200000, ceiling: 4000000 },
  };
  const request = async (path: string, init?: RequestInit) => {
    if (path === '/extensions') return Response.json([
      { id: 'com.marius.awm', enabled: options.enabled ?? true, panels: [{ id: 'awm', title: 'AWM' }] },
      { id: 'com.marius.backlog', enabled: options.enabled ?? true, panels: [{ id: 'aifredas-backlog', title: 'Backlog', browserItemNavigation: options.itemNavigation }] },
    ]);
    if (path === '/rail-status') return Response.json({ badges: {} });
    const { toolName, args } = JSON.parse(String(init?.body));
    calls.push({ path, toolName, args });
    if (toolName === 'awm.manager_state') return Response.json({ result: { ok: true, openCount: 6 } });
    if (toolName === 'awm.run_status') return Response.json({ result: { ok: true, projection: {
      v: 13, kind: 'run_status', audience: 'panel', rev: 12, stale: options.stale ?? false, asOf: new Date().toISOString(), data: { desk, killAction: options.killAction },
    } } });
    if (toolName === 'awm.kill_switch') {
      desk.kill.on = args.args.enabled;
      return Response.json({ result: { ok: true, receipt: { on: desk.kill.on } } });
    }
    const item = { key: 'AIF-123', title: 'Fix filtering', status: 'ready', description: 'Preserve filters on return' };
    if (toolName === 'backlog.panel_list') return Response.json({ result: { items: [item] } });
    if (toolName === 'backlog.panel_item') return Response.json({ result: item });
    throw new Error('Unexpected tool');
  };
  render(<BrowserWorkspaceViews request={request} pdf={null} pdfName={null} workspacePath="/workspace"
    openSession={vi.fn()} onOpenFile={vi.fn()}><p>Session list</p></BrowserWorkspaceViews>);
  return { calls, desk };
}

it('opens Desk from Scout with the footer AWM control', async () => {
  const previous = location.href;
  desktopTools();
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Scout' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Scout' }).getAttribute('aria-pressed')).toBe('true'));
    expect(location.hash).toBe('#manager');
    fireEvent.click(await screen.findByRole('button', { name: 'Open AWM controls' }));
    expect(location.hash).toBe('#workspace');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Desk' }).getAttribute('aria-pressed')).toBe('true'));
  } finally { history.replaceState(history.state, '', previous); }
});

it('reads Scout and capacity through the owning panel and confirms before changing admission', async () => {
  const { calls } = desktopTools();
  const scout = await screen.findByRole('button', { name: 'Scout' });
  await within(scout).findByText('6');
  expect(calls).toContainEqual({ path: '/extensions/com.marius.awm/tool', toolName: 'awm.manager_state', args: { summaryOnly: true } });
  const footer = within(screen.getByRole('contentinfo'));
  expect(footer.getByText('5 / 18').textContent).toBe('5 / 18');
  expect(footer.getByText('1.2M / 4M').textContent).toBe('1.2M / 4M');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  try {
    const pause = footer.getByRole('button', { name: 'Pause all' });
    fireEvent.click(pause);
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some(c => c.toolName === 'awm.kill_switch')).toBe(false);
    fireEvent.click(pause);
    await footer.findByRole('button', { name: 'Resume' });
    expect(calls.filter(c => c.toolName === 'awm.kill_switch')).toEqual([{
      path: '/extensions/com.marius.awm/tool', toolName: 'awm.kill_switch',
      args: { v: 13, expectedRev: 4, requestId: expect.any(String), args: { enabled: true } },
    }]);
    fireEvent.click(footer.getByRole('button', { name: 'Resume' }));
    await footer.findByRole('button', { name: 'Pause all' });
    expect(confirm).toHaveBeenCalledTimes(3);
    const changes = calls.filter(c => c.toolName === 'awm.kill_switch');
    expect(changes[1].args.args).toEqual({ enabled: false });
    expect(changes[1].args.requestId).not.toBe(changes[0].args.requestId);
  } finally { confirm.mockRestore(); }
});

it('does not send a pause after the displayed configuration changes', async () => {
  const { calls, desk } = desktopTools();
  const pause = await screen.findByRole('button', { name: 'Pause all' });
  desk.configRev++;
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    fireEvent.click(pause);
    await screen.findByText(/AWM changed/);
    expect(calls.some(c => c.toolName === 'awm.kill_switch')).toBe(false);
  } finally { confirm.mockRestore(); }
});

it('searches and reads a Backlog ticket with the enabled panel and keeps its native view reachable', async () => {
  const { calls } = desktopTools();
  await screen.findByRole('button', { name: 'Backlog' });
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'filtering' } });
  fireEvent.click(await screen.findByRole('button', { name: /AIF-123.*Fix filtering/ }));
  await screen.findByText('Preserve filters on return');
  expect(calls.filter(c => c.toolName.startsWith('backlog.'))).toEqual([
    { path: '/extensions/com.marius.backlog/tool', toolName: 'backlog.panel_list', args: { q: 'filtering', status: 'all', limit: 10 } },
    { path: '/extensions/com.marius.backlog/tool', toolName: 'backlog.panel_item', args: { key: 'AIF-123' } },
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Open Backlog' }));
  await screen.findByRole('region', { name: 'Backlog' });
  expect((search as HTMLInputElement).value).toBe('');
});

it('leaves panel-managed AWM actions to Desk', async () => {
  const { calls } = desktopTools({ killAction: { reasons: ['Not permitted'] } });
  await screen.findByText('5 / 18');
  expect(screen.queryByRole('button', { name: 'Pause all' })).toBeNull();
  expect(calls.some(c => c.toolName === 'awm.kill_switch')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Open AWM controls' }));
  await screen.findByRole('region', { name: 'AWM' });
});

it('withdraws capacity and pause when AWM reports stale data', async () => {
  desktopTools({ stale: true });
  await screen.findByText(/AWM unavailable/);
  expect(screen.queryByRole('button', { name: 'Pause all' })).toBeNull();
  expect(screen.queryByText('5 / 18')).toBeNull();
});

it('never calls disabled panel tools from PC status or search', async () => {
  const { calls } = desktopTools({ enabled: false });
  fireEvent.click(screen.getByRole('button', { name: 'Tools' }));
  fireEvent.click(screen.getByRole('button', { name: 'Installed extensions' }));
  await screen.findAllByText(/Disabled/);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'filters' } });
  expect(screen.queryByRole('button', { name: 'Scout' })).toBeNull();
  expect(calls).toEqual([]);
});

it('opens search hits in an opted-in sheet and restores the selected ticket on Back and Forward', async () => {
  const { calls } = desktopTools({ itemNavigation: true });
  await screen.findByRole('button', { name: 'Backlog' });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'filters' } });
  fireEvent.click(await screen.findByRole('button', { name: /AIF-123.*Fix filtering/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Issue AIF-123' }));
  await screen.findByRole('button', { name: 'Issue AIF-9998' });
  expect(calls.some(c => c.toolName === 'backlog.panel_item')).toBe(false);
  act(() => history.back());
  await screen.findByRole('button', { name: 'Issue AIF-123' });
  act(() => history.back());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Sessions' }).getAttribute('aria-pressed')).toBe('true'));
  act(() => history.go(2));
  await screen.findByRole('button', { name: 'Issue AIF-9998' });
});

it('opens a panel link directly in the desktop Backlog sheet and returns to Desk in one Back', async () => {
  desktopTools({ itemNavigation: true });
  fireEvent.click(await screen.findByRole('button', { name: /^Desk/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open ticket' }));
  await screen.findByRole('button', { name: 'Issue AIF-123' });
  fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
  await screen.findByRole('button', { name: 'Open ticket' });
  expect(screen.getByRole('button', { name: /^Desk/ }).getAttribute('aria-pressed')).toBe('true');
});

it.each([
  { itemNavigation: false, link: 'Open ticket' },
  { itemNavigation: true, link: 'Invalid key' },
])('keeps plain Backlog navigation for "$link" with item support $itemNavigation', async ({ itemNavigation, link }) => {
  desktopTools({ itemNavigation });
  fireEvent.click(await screen.findByRole('button', { name: /^Desk/ }));
  fireEvent.click(await screen.findByRole('button', { name: link }));
  const panel = await screen.findByRole('region', { name: 'Backlog' });
  expect(within(panel).queryByRole('button', { name: /^Issue .+/ })).toBeNull();
});
