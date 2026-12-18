import React, { useCallback, useEffect, useState } from 'react';
import type { PanelHostComponents } from '@nimbalyst/extension-sdk';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { BrowserHostExtension, BrowserHostSchedule } from '../../shared/browserHost';
import { BrowserPanel, type RegisterBrowserPanelBridge } from './BrowserPanel';
import { useBrowserRefresh } from './useBrowserRefresh';
import { prunePanelGutterBadges, setPanelGutterBadge } from '../extensions/panels/panelGutterBadges';
import type { BrowserHostRailStatus } from '../../shared/browserHost';
import { PanelGutterBadgeBubble } from '../extensions/panels/PanelGutterBadgeBubble';
import { PhoneSessions, PhoneTabs, type PhoneSessionProps, usePhoneWidth, phonePanels, visibleSessions } from './BrowserPhone';

type Request = (path: string, init?: RequestInit) => Promise<Response>;
const DesktopUsage = React.lazy(() => import('./BrowserRailStatus'));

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

export function BrowserWorkspaceViews({ request, pdf, pdfName, workspacePath, openSession, onOpenFile, components, registerPanelBridge, connectionControl, phoneSessions, children }:
  { request: Request; pdf: React.ReactNode; pdfName: string | null; workspacePath: string;
    openSession: (id: string) => void; onOpenFile: (path: string) => void;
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

  const panels = (installed ?? []).flatMap((extension) =>
    (extension.panels ?? []).map((panel) => ({ extensionId: extension.id, panel, viewId: `${extension.id}/${panel.id}` })),
  ).sort((a, b) => (a.panel.order ?? 100) - (b.panel.order ?? 100));
  const tabs = panels.filter(p => p.viewId === phonePanels.desk || p.viewId === phonePanels.backlog);
  const view = phone && !tabs.some(p => p.viewId === selection) ? 'sessions' : selection;
  const showSessions = view === 'sessions' && (installed !== null || !!error);
  const onSessions = phone && phone.onSessions;
  React.useLayoutEffect(() => {
    if (onSessions) onSessions(showSessions, showSessions ? chat : undefined);
  }, [onSessions, showSessions, chat]);
  const active = panels.find(({ viewId }) => view === viewId);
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
  const openPanel = useCallback((id: string) => {
    const target = (installed ?? []).flatMap(entry => (entry.panels ?? [])
      .filter(panel => panel.id === id || `${entry.id}.${panel.id}` === id)
      .map(panel => `${entry.id}/${panel.id}`))[0];
    if (target) setView(target);
    else setNavigationError('Extension panel is unavailable');
  }, [installed, setView]);
  const openFile = useCallback((path: string) => {
    if (path.startsWith('session://')) goToSession(path.slice('session://'.length).split('/')[0]);
    else if (pdfName && path === `${workspacePath}/${pdfName}`) setView('pdf');
    else onOpenFile(path.startsWith('/') ? path : `${workspacePath}/${path}`);
  }, [goToSession, onOpenFile, pdfName, workspacePath, setView]);
  const close = useCallback(() => setView('sessions'), [setView]);
  useEffect(() => setNavigationError(''), [view]);

  function railButton(id: string, label: string, icon: string, panelId?: string) {
    const active = view === id;
    return (
      <button key={id} type="button" title={label} aria-label={label} aria-pressed={active}
        onClick={() => setView(active ? 'sessions' : id)}>
        <MaterialSymbol icon={icon} size={20} fill={active} />
        {panelId && <PanelGutterBadgeBubble panelId={panelId} />}
      </button>
    );
  }

  // Don't mount Sessions (including permission requests) while discovering the initial Desk tab.
  if (phone && installed === null && !error) return <p role="status">Loading workspace…</p>;

  return (
    <div className={phone ? 'browser-host-layout browser-phone' : 'browser-host-layout'}>
      {!phone && <nav className="browser-host-rail" aria-label="Workspace views">
        {railButton('sessions', 'Sessions', 'forum')}
        {panels.map(({ extensionId, viewId, panel }) =>
          railButton(viewId, panel.title, panel.icon || 'extension', `${extensionId}.${panel.id}`))}
        {pdf && railButton('pdf', 'PDF Viewer', 'picture_as_pdf')}
        {railButton('automations', 'Automations', 'schedule')}
        {railButton('installed', 'Installed extensions', 'extension')}
        {connectionControl}
        <React.Suspense fallback={null}><DesktopUsage request={request} /></React.Suspense>
      </nav>}
      <section className="browser-host-extension">
        {view === 'sessions' && (phone
          ? <PhoneSessions {...phone} request={request} chat={chat} open={goToSession} back={backToSessions}
              connectionControl={connectionControl} />
          : children)}
        {view === 'pdf' && pdf}
        {view === 'automations' && <Automations request={request} />}
        {navigationError && <p role="alert">{navigationError}</p>}
        {active && <BrowserPanel key={view} browserPhone={!!phone} request={request} extensionId={active.extensionId}
          panel={active.panel} workspacePath={workspacePath} openPanel={openPanel}
          close={close} openFile={openFile} openSession={goToSession} components={components}
          registerBridge={registerPanelBridge} />}
        {view === 'installed' && (
          <section className="browser-host-automations" aria-label="Installed extensions">
            {error && <p role="status">{error}</p>}
            <ul>{installed?.map((extension) => (
              <li key={extension.id}>
                {extension.name} {extension.version} · {extension.enabled ? 'Enabled' : 'Disabled'}
                {extension.panels?.map((panel) => (
                  <button key={panel.id} type="button" onClick={() => setView(`${extension.id}/${panel.id}`)}>
                    Open {panel.title}
                  </button>
                ))}
              </li>
            ))}</ul>
          </section>
        )}
      </section>
      {phone && <PhoneBadges request={request} />}
      {phone && !(view === 'sessions' && chat) && <PhoneTabs view={view} panels={tabs} alerts={phone.alerts}
        waiting={phone.waiting ?? visibleSessions(phone.history).filter(s => s.hasPendingInteractivePrompt).length}
        select={setView} />}
    </div>
  );
}
