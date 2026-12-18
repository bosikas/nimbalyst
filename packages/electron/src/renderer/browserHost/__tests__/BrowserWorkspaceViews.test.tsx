import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BrowserHostPanel } from '../../../shared/browserHost';
import { PhoneWorkspace } from '../PhoneWorkspace';
import { BrowserWorkspaceViews } from '../BrowserExtensions';
import '../BrowserRailStatus'; // Preload the lazy desktop chunk for these sign-in tests.

vi.mock('../BrowserPanel', () => ({
  BrowserPanel: ({ panel, openSession, openFile }: {
    panel: BrowserHostPanel; openSession: (id: string) => void; openFile: (path: string) => void;
  }) => (
    <section aria-label={panel.title}>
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

it('opens an extension directly from the rail and returns to Sessions from a panel link', async () => {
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
      id: 'backlog', name: 'Backlog', version: '1.0.0', enabled: true,
      panels: [{ id: 'backlog', title: 'Backlog', icon: 'checklist', order: 56 }],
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
