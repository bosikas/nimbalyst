import React, { useCallback, useEffect, useState } from 'react';
import type { PanelHostComponents } from '@nimbalyst/extension-sdk';
import type { BrowserHostExtension, BrowserHostSchedule, BrowserHostSessionHistory } from '../../shared/browserHost';
import { BrowserPanel, type BrowserItem, type RegisterBrowserPanelBridge } from './BrowserPanel';
import { useBrowserRefresh } from './useBrowserRefresh';
import { prunePanelGutterBadges, setPanelGutterBadge } from '../extensions/panels/panelGutterBadges';
import type { BrowserHostRailStatus } from '../../shared/browserHost';
import { useDesktopHistory, type DesktopPage } from './useDesktopHistory';
import type { DraftProfile } from './DesktopSessionDraft';
import { bindPanelTool } from './browserRequest';
import { DesktopCapacity } from './DesktopCapacity';
import { DesktopNavigation, openDesktopDesk } from './DesktopNavigation';
import { PhoneSessions, PhoneTabs, type PhoneSessionProps, usePhoneWidth, phonePanels, visibleSessions } from './BrowserPhone';

type Request = (path: string, init?: RequestInit) => Promise<Response>;
const DesktopUsage = React.lazy(() => import('./BrowserRailStatus'));

function useVisited(id: string) {
  const [visited, setVisited] = useState<string[]>([]);
  React.useLayoutEffect(() => {
    if (id && !visited.includes(id)) setVisited([...visited, id]);
  }, [id, visited]);
  return visited;
}

function PhoneBadges({ request }: { request: Request }) {
  const load = useCallback(async (signal: AbortSignal) =>
    (await request('/rail-status', { signal })).json() as Promise<BrowserHostRailStatus>, [request]);
  const apply = useCallback(({ badges }: BrowserHostRailStatus) => {
    prunePanelGutterBadges(new Set(Object.keys(badges)));
    for (const [id, badge] of Object.entries(badges)) setPanelGutterBadge(id, badge.count, badge.tone);
  }, []);
  useBrowserRefresh(load, apply, 5000);
  useEffect(() => () => prunePanelGutterBadges(new Set()), []);
  return null;
}

const week = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function Automations({ request }: { request: Request }) {
  const [schedule, setSchedule] = useState<BrowserHostSchedule['type']>('daily');
  const [automations, setAutomations] = useState('');
  const [feedback, setFeedback] = useState('');
  const [saving, setSaving] = useState(false);

  async function load() {
    const response = await request('/automations');
    return (await response.json() as { text: string }).text;
  }

  useEffect(() => {
    let active = true;
    void load().then((text) => {
      if (active) setAutomations(text);
    }).catch((error: Error) => {
      if (active) setFeedback(error.message);
    });
    return () => { active = false; };
  }, [request]);

  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setSaving(true);
    setFeedback('');
    try {
      await request('/automations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: fields.get('title'),
          prompt: fields.get('prompt'),
          type: schedule,
          time: fields.get('time'),
          days: fields.getAll('days'),
          minutes: Number(fields.get('minutes')),
        }),
      });
      form.reset();
      setFeedback('Automation scheduled');
      void load().then(setAutomations).catch(() => {
        setFeedback('Automation scheduled. Reopen Automations to refresh the list.');
      });
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Could not schedule automation');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="browser-host-automations" aria-label="Automations">
      <form onSubmit={(event) => void create(event)}>
        <label>Name<input name="title" required maxLength={120} /></label>
        <label>Prompt<textarea name="prompt" required maxLength={32000} /></label>
        <label>Schedule<select value={schedule} onChange={(event) =>
          setSchedule(event.target.value as BrowserHostSchedule['type'])}>
          <option value="daily">Daily</option>
          <option value="weekly">Weekly</option>
          <option value="interval">Interval</option>
        </select></label>
        {schedule === 'interval'
          ? <label>Minutes<input name="minutes" type="number" min={1} max={10080} required /></label>
          : <label>Time on the Linux host<input name="time" type="time" required /></label>}
        {schedule === 'weekly' && (
          <fieldset><legend>Days</legend>{week.map((day) =>
            <label key={day}><input name="days" type="checkbox" value={day} /> {day}</label>
          )}</fieldset>
        )}
        <button type="submit" disabled={saving}>Schedule automation</button>
      </form>
      {feedback && <p role="status">{feedback}</p>}
      {automations && <pre>{automations}</pre>}
    </section>
  );
}

export function BrowserWorkspaceViews({ request, pdf, pdfName, workspacePath, workspaceName, sessionHistory, connectionError, selectedSession, draftProfile, restoreSession, filePath, openSession, onOpenFile, components, registerPanelBridge, connectionControl, phoneSessions, children }:
  { request: Request; pdf: React.ReactNode; pdfName: string | null; workspacePath: string; workspaceName?: string;
    sessionHistory?: BrowserHostSessionHistory;
    selectedSession?: string; filePath?: string | null; connectionError?: string;
    draftProfile?: DraftProfile | null;
    restoreSession?: (id: string | undefined, draft: DraftProfile | null) => void;
    openSession: (id: string) => void; onOpenFile: (path: string | null) => void;
    components?: PanelHostComponents; registerPanelBridge?: RegisterBrowserPanelBridge;
    connectionControl?: React.ReactNode; phoneSessions?: PhoneSessionProps; children: React.ReactNode }) {
  const narrow = usePhoneWidth();
  const phone = narrow && phoneSessions;
  const [selection, setSelection] = useState(phone ? phonePanels.desk : 'sessions');
  const [chat, setChat] = useState<string>();
  const onPhone = !!phone;
  const scope = performance.timeOrigin + React.useId();
  React.useLayoutEffect(() => {
    if (!onPhone) return;
    const restore = (event: PopStateEvent) => {
      const page = event.state?.phonePage;
      if (page?.scope !== scope) return;
      setSelection(page.view);
      setChat(page.chat);
      if (page.chat) openSession(page.chat);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [onPhone, scope, openSession]);
  const [installed, setInstalled] = useState<BrowserHostExtension[] | null>(null);
  const [error, setError] = useState('');
  const [navigationError, setNavigationError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void request('/extensions', { signal: controller.signal })
      .then((response) => response.json() as Promise<BrowserHostExtension[]>)
      .then(setInstalled)
      .catch((err: Error) => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [request]);

  const panels = React.useMemo(() => (installed ?? []).filter(entry => entry.enabled).flatMap((extension) =>
    (extension.panels ?? []).map((panel) => ({ extensionId: extension.id, panel, viewId: `${extension.id}/${panel.id}` })),
  ).sort((a, b) => (a.panel.order ?? 100) - (b.panel.order ?? 100)), [installed]);
  const { desk, backlog } = React.useMemo(() => {
    const tool = (id: string) => {
      const owner = !onPhone && panels.find(panel => panel.viewId === id);
      return owner ? bindPanelTool(request, owner.extensionId) : undefined;
    };
    return { desk: tool(phonePanels.desk), backlog: tool(phonePanels.backlog) };
  }, [panels, request, onPhone]);
  const tabs = panels.filter(p => p.viewId === phonePanels.desk || p.viewId === phonePanels.backlog);
  const view = phone && !tabs.some(p => p.viewId === selection) ? 'sessions' : selection;
  const showSessions = view === 'sessions' && (installed !== null || !!error);
  const onSessions = phone && phone.onSessions;
  React.useLayoutEffect(() => {
    if (onSessions) onSessions(showSessions, showSessions ? chat : undefined);
  }, [onSessions, showSessions, chat]);
  const supportsTickets = !!backlog && panels.some(p => p.viewId === phonePanels.backlog && p.panel.browserItemNavigation);
  const [ticket, setTicket] = useState('');
  const sheets = useVisited(ticket);
  const browserItem = React.useMemo<BrowserItem | undefined>(() => supportsTickets ? {
    key: ticket,
    select: setTicket,
    render: sheet => sheets.map(key =>
      <React.Activity key={key} mode={key === ticket ? 'visible' : 'hidden'}>{sheet(key)}</React.Activity>),
  } : undefined, [supportsTickets, ticket, sheets]);
  const restore = useCallback((page: DesktopPage) => {
    setSelection(page.view);
    setTicket(page.item ?? '');
    setChat(page.session);
    if (restoreSession) restoreSession(page.session, page.draft ?? null);
    else if (page.session) openSession(page.session);
    if (page.file !== filePath) onOpenFile(page.file ?? null);
  }, [restoreSession, openSession, filePath, onOpenFile]);
  const canGoBack = useDesktopHistory(!onPhone, scope, {
    view, session: selectedSession || chat, draft: draftProfile, file: filePath, item: ticket,
  }, restore);
  const running = React.useMemo(() => onPhone ? 0 :
    visibleSessions(sessionHistory).filter(session => session.processing).length, [sessionHistory, onPhone]);
  // Only mount visited panels. Activity keeps DOM state (including scroll and
  // form fields) while detaching hidden panels' global bridges and effects.
  const visited = useVisited(onPhone ? '' : view);
  const retained = (id: string, content: React.ReactNode) => {
    if (onPhone) return view === id ? <React.Fragment key={id}>{content}</React.Fragment> : null;
    if (id !== view && !visited.includes(id)) return null;
    return <React.Activity key={id} mode={id === view ? 'visible' : 'hidden'}>{content}</React.Activity>;
  };
  React.useLayoutEffect(() => {
    if (!onPhone || (!installed && !error) || history.state?.phonePage?.scope === scope) return;
    history.replaceState({ phonePage: { scope, view, chat } }, '');
  }, [onPhone, installed, error, scope, view, chat]);
  const setView = useCallback((next: string, id?: string) => {
    if (onPhone) {
      const previous = history.state?.phonePage;
      if (previous?.scope === scope && previous.view === next && previous.chat === id) return;
      const fromList = previous?.view === 'sessions' && !previous.chat;
      const state = { phonePage: { scope, view: next, chat: id, fromList } };
      // A panel link that just changed the hash already created a browser entry.
      if (!previous && location.hash) history.replaceState(state, '');
      else history.pushState(state, '', location.pathname + location.search);
    }
    setChat(id);
    setSelection(next);
  }, [onPhone, scope]);
  function backToSessions() {
    if (history.state?.phonePage?.fromList) return history.back();
    // The header always leads to Sessions, even when Desk opened the chat.
    history.replaceState({ phonePage: { scope, view: 'sessions' } }, '');
    setChat(undefined);
  }
  const goToSession = useCallback((id: string) => {
    openSession(id);
    setView('sessions', id);
  }, [openSession, setView]);
  const openTicket = useCallback((key: string) => {
    setTicket(key);
    setView(phonePanels.backlog);
  }, [setView]);
  const openPanel = useCallback((id: string, item?: string) => {
    const target = panels.find(p => p.panel.id === id || `${p.extensionId}.${p.panel.id}` === id);
    if (supportsTickets && target?.viewId === phonePanels.backlog && typeof item === 'string' && /^AIF-\d+$/.test(item)) {
      return openTicket(item);
    }
    if (target) setView(target.viewId);
    else setNavigationError('Extension panel is unavailable');
  }, [panels, setView, supportsTickets, openTicket]);
  const openFile = useCallback((path: string) => {
    if (path.startsWith('session://')) goToSession(path.slice('session://'.length).split('/')[0]);
    else if (pdfName && path === `${workspacePath}/${pdfName}`) setView('pdf');
    else onOpenFile(path.startsWith('/') ? path : `${workspacePath}/${path}`);
  }, [goToSession, onOpenFile, pdfName, workspacePath, setView]);
  const close = useCallback(() => setView('sessions'), [setView]);
  useEffect(() => setNavigationError(''), [view]);

  // Don't mount Sessions (including permission requests) while discovering the initial Desk tab.
  if (phone && installed === null && !error) return <p role="status">Loading workspace…</p>;

  return (
    <div className={phone ? 'browser-host-layout browser-phone' : 'browser-host-layout'}>
      {!phone && <DesktopNavigation workspace={workspaceName || workspacePath.split(/[\\/]/).pop() || 'Nimbalyst'}
        sessions={sessionHistory} desk={desk} backlog={backlog} connectionControl={connectionControl} connectionError={connectionError} canGoBack={canGoBack} view={view} select={setView} openSession={goToSession} pdf={!!pdf}
        openTicket={supportsTickets ? openTicket : undefined}
        panels={panels.map(({ extensionId, viewId, panel }) => ({
          id: viewId, label: panel.title, icon: panel.icon || 'extension', panelId: `${extensionId}.${panel.id}`,
        }))}>
        <React.Suspense fallback={null}><DesktopUsage request={request} /></React.Suspense>
      </DesktopNavigation>}
      <section className="browser-host-extension">
        {retained('sessions', phone
          ? <PhoneSessions {...phone} request={request} chat={chat} open={goToSession} back={backToSessions}
              connectionControl={connectionControl} />
          : children)}
        {retained('pdf', pdf)}
        {retained('automations', <Automations request={request} />)}
        {navigationError && <p role="alert">{navigationError}</p>}
        {panels.map(({ viewId, extensionId, panel }) => retained(viewId, <BrowserPanel browserPhone={!!phone} request={request} extensionId={extensionId}
          browserItem={viewId === phonePanels.backlog ? browserItem : undefined}
          panel={panel} workspacePath={workspacePath} openPanel={openPanel}
          close={close} openFile={openFile} openSession={goToSession} components={components}
          registerBridge={registerPanelBridge} />))}
        {view === 'installed' && (
          <section className="browser-host-automations" aria-label="Installed extensions">
            {error && <p role="status">{error}</p>}
            <ul>{installed?.map((extension) => (
              <li key={extension.id}>
                {extension.name} {extension.version} · {extension.enabled ? 'Enabled' : 'Disabled'}
                {extension.enabled && extension.panels?.map((panel) => (
                  <button key={panel.id} type="button" onClick={() => setView(`${extension.id}/${panel.id}`)}>
                    Open {panel.title}
                  </button>
                ))}
              </li>
            ))}</ul>
          </section>
        )}
      </section>
      {!phone && <footer className="browser-host-status">
        {desk && <DesktopCapacity tool={desk} open={() => openDesktopDesk(view, setView)} />}
        {sessionHistory && <span>{running} {running === 1 ? 'session' : 'sessions'} running</span>}
        <span role="status">{connectionError || (sessionHistory ? 'Connected' : 'Connecting…')}</span>
      </footer>}
      {phone && <PhoneBadges request={request} />}
      {phone && !(view === 'sessions' && chat) && <PhoneTabs view={view} panels={tabs} alerts={phone.alerts}
        waiting={phone.waiting ?? visibleSessions(phone.history).filter(s => s.hasPendingInteractivePrompt).length}
        select={setView} />}
    </div>
  );
}
