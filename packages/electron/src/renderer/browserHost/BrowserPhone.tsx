import React, { useMemo, useState, useSyncExternalStore } from 'react';
import type { BrowserHostSessionHistory } from '../../shared/browserHost';
import type { pendingBrowserPermissions } from '../../shared/browserHost';
import { getPanelGutterBadge, subscribePanelGutterBadges } from '../extensions/panels/panelGutterBadges';
import { isAwmSession, sessionListScope } from '../components/AgenticCoding/sessionTreeModel';
import './browserPhone.css';

export const phonePanels = {
  desk: 'com.marius.awm/awm',
  backlog: 'com.marius.backlog/aifredas-backlog',
};

export function usePhoneWidth() {
  const size = useMemo(() => window.matchMedia?.('(width < 600px)'), []);
  return useSyncExternalStore(useMemo(() => (changed: () => void) => {
    size?.addEventListener('change', changed);
    return () => size?.removeEventListener('change', changed);
  }, [size]), () => size?.matches ?? false);
}

const icons = {
  disconnect: <path d="m3 3 18 18M9 5l1-1a5 5 0 0 1 7 0l3 3a5 5 0 0 1 0 7l-1 1M5 9l-1 1a5 5 0 0 0 0 7l3 3a5 5 0 0 0 7 0l1-1"/>,
  Desk: <><rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M3.5 9.5h17M9 9.5V20"/></>,
  Sessions: <path d="M5 18.5 3.8 21l3.6-1.2A9 9 0 1 0 5 18.5Z"/>,
  Backlog: <><path d="M9 6.5h11M9 12h11M9 17.5h11"/>{[6.5, 12, 17.5].map(y => <circle key={y} cx="4.75" cy={y} r=".9"/>)}</>,
  back: <path d="m14.5 5.5-6.5 6.5 6.5 6.5"/>,
  compose: <path d="M12 4.5H6.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V12M17.6 3.9a1.9 1.9 0 0 1 2.6 2.6L12.5 14.2 9.5 15l.8-3Z"/>,
  search: <><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></>,
};

export function PhoneIcon({ name }: { name: keyof typeof icons }) {
  return <svg className="browser-phone-icon" viewBox="0 0 24 24" aria-hidden="true">{icons[name]}</svg>;
}

export function PhoneTabs({ view, panels, waiting, select, alerts }: {
  alerts?: React.ReactNode;
  view: string; panels: { viewId: string }[]; waiting: number; select: (id: string) => void;
}) {
  const desk = useSyncExternalStore(subscribePanelGutterBadges,
    () => getPanelGutterBadge(phonePanels.desk.replace('/', '.')));
  function tab(label: 'Desk' | 'Sessions' | 'Backlog', id: string, count = 0) {
    if (id !== 'sessions' && !panels.some(panel => panel.viewId === id)) return null;
    return <button type="button" aria-label={label} aria-current={id === view ? 'page' : undefined}
      aria-description={count > 0 ? `${count} waiting for you` : undefined} onClick={() => select(id)}>
      <PhoneIcon name={label}/>{label}
      {count > 0 && <span className="browser-phone-badge" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
    </button>;
  }
  return <nav className="browser-phone-tabs" aria-label="Workspace views">
    {tab('Desk', phonePanels.desk, desk?.count)}
    {tab('Sessions', 'sessions', waiting)}
    {tab('Backlog', phonePanels.backlog)}
    {alerts}
  </nav>;
}

export interface PhoneSessionProps {
  alerts?: React.ReactNode;
  history?: BrowserHostSessionHistory;
  waiting?: number;
  onSessions?: (visible: boolean, chat?: string) => void;
  hasOlder?: boolean;
  loading?: boolean;
  loadOlder?: () => void;
  searchAll?: (active: boolean) => void;
  error?: string;
  create: () => Promise<string>;
  render: (id: string) => React.ReactNode;
}

export function visibleSessions(history: BrowserHostSessionHistory = []) {
  return history.filter(s => !s.contextOnly && !s.isArchived && s.sessionType !== 'workstream');
}

function groupSessions(history: BrowserHostSessionHistory | undefined, query: string) {
  const groups = new Map<string, BrowserHostSessionHistory>([['Waiting for you', []], ['Running', []]]);
  const byId = new Map(history?.map(s => [s.id, s]));
  const awm: BrowserHostSessionHistory = [];
  const needle = query.trim().toLocaleLowerCase();
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  for (const session of visibleSessions(history).sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!(session.title || 'Untitled session').toLocaleLowerCase().includes(needle)) continue;
    if (isAwmSession(session) || sessionListScope(session, byId) === 'awm') {
      awm.push(session);
      continue;
    }
    const day = new Date(session.updatedAt);
    const group = session.hasPendingInteractivePrompt ? 'Waiting for you' : session.processing ? 'Running'
      : day.toDateString() === today.toDateString() ? 'Today'
      : day.toDateString() === yesterday.toDateString() ? 'Yesterday' : date.format(day);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(session);
  }
  const sections = [...groups].filter(([, rows]) => rows.length);
  if (awm.length) {
    awm.sort((a, b) => Number(!!b.hasPendingInteractivePrompt) - Number(!!a.hasPendingInteractivePrompt));
    sections.unshift(['AWM sessions', awm]);
  }
  return sections;
}

function timeLabel(updated: number, active: boolean) {
  const minutes = Math.floor((Date.now() - updated) / 60000);
  if (active && minutes < 60) return minutes < 1 ? 'now' : `${minutes}m`;
  return new Date(updated).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

type Request = (path: string, init?: RequestInit) => Promise<Response>;

function WaitingPermission({ session, request }: { session: BrowserHostSessionHistory[number]; request: Request }) {
  const [prompt, setPrompt] = useState<ReturnType<typeof pendingBrowserPermissions>[number]>();
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState('');
  const path = '/sessions/' + encodeURIComponent(session.id);
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setPrompt(undefined);
    setFailure('');
    void request(path + '?permissions=1', { signal }).then(response => response.json()).then((permissions: ReturnType<typeof pendingBrowserPermissions>) => {
      if (signal.aborted) return;
      const first = permissions[0];
      // Complex and destructive requests need the full context and warnings in chat.
      if (permissions.length === 1 && first.rawCommand && !first.isDestructive && !first.warnings?.length) {
        setPrompt(first);
      }
    }).catch(() => { if (!signal.aborted) setFailure('Open chat to review this request'); });
    return () => controller.abort();
  }, [path, request, session.updatedAt]);

  async function answer(decision: 'allow' | 'deny') {
    if (!prompt || sending) return;
    setSending(true);
    try {
      await request(path + '/permission', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: prompt.requestId, decision }),
      });
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : 'Open chat to review this request');
    } finally {
      setSending(false);
      setPrompt(undefined);
    }
  }
  if (failure) return <p role="alert" className="browser-phone-permission select-text">{failure}</p>;
  if (!prompt) return null;
  return <div className="browser-phone-permission">
    <p className="select-text">Allow {prompt.toolName}: {prompt.rawCommand}</p>
    <div>
      <button type="button" disabled={sending} onClick={() => void answer('deny')}>Deny</button>
      <button type="button" disabled={sending} onClick={() => void answer('allow')}>Allow</button>
    </div>
  </div>;
}

export function PhoneSessions({ history, hasOlder, loading, loadOlder, searchAll, error, chat, open, back, create, render, connectionControl, request }: PhoneSessionProps & {
  request: Request;
  chat?: string; open: (id: string) => void; back: () => void; connectionControl: React.ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [showAwm, setShowAwm] = useState(false);
  const list = React.useRef<HTMLDivElement>(null);
  const position = React.useRef(0);
  React.useLayoutEffect(() => {
    if (!chat && list.current) list.current.scrollTop = position.current;
  }, [chat]);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState('');
  const groups = useMemo(() => chat ? [] : groupSessions(history, query), [history, query, chat]);
  async function start() {
    setCreating(true);
    setFailure('');
    try {
      const id = await create();
      position.current = list.current?.scrollTop ?? 0;
      open(id);
    }
    catch (cause) { setFailure(cause instanceof Error ? cause.message : 'Could not create session'); }
    finally { setCreating(false); }
  }
  if (chat) {
    const current = history?.find(s => s.id === chat);
    return <div className="browser-phone-chat">
      <header>
        <button type="button" aria-label="Back to sessions" onClick={back}><PhoneIcon name="back"/></button>
        <div><h1>{current?.title || 'Session'}</h1><span>{current?.model || current?.provider}</span></div>
        {connectionControl}
      </header>
      {render(chat)}
    </div>;
  }
  return <div className="browser-phone-sessions" ref={list}>
    <header>
      <h1>Sessions</h1>
      {connectionControl}
      <button type="button" onClick={() => void start()} disabled={creating} aria-label="New session"><PhoneIcon name="compose"/></button>
    </header>
    <label className="browser-phone-search">
      <PhoneIcon name="search"/>
      <input type="search" autoComplete="off" placeholder="Search sessions…" aria-label="Search sessions"
        value={query} onChange={event => {
          setQuery(event.target.value);
          searchAll?.(!!event.target.value.trim());
        }} />
    </label>
    {(failure || error) && <p role="alert" className="select-text">{failure || error}</p>}
    {(loading || !history) && !error && <p role="status">Loading sessions…</p>}
    {history && !loading && !groups.length && <p role="status">{query.trim() ? 'No matching sessions' : 'No sessions yet'}</p>}
    {groups.map(([group, rows]) => {
      const active = group === 'Waiting for you' || group === 'Running';
      const awm = group === 'AWM sessions';
      const waiting = awm && rows.filter(s => s.hasPendingInteractivePrompt).length;
      const disclosure = awm && !query.trim();
      return <section key={group}>
        {disclosure ? <button type="button" className="browser-phone-awm" aria-expanded={showAwm}
          onClick={() => setShowAwm(value => !value)}>
          {group} <span>{rows.length}</span>{!!waiting && <strong>{waiting} waiting</strong>}
        </button> : <h2>{group}{active && <span>{rows.length}</span>}</h2>}
        {(!disclosure || showAwm) &&
        <div className="browser-phone-group">{rows.map(session => {
          const summary = session.workSummary;
          const detail = !session.hasPendingInteractivePrompt && (summary?.outcome || summary?.scope || session.model || session.provider);
          return <div className="browser-phone-row" key={session.id}>
            <button type="button" onClick={() => {
              position.current = list.current?.scrollTop ?? 0;
              open(session.id);
            }}
              data-state={session.hasPendingInteractivePrompt ? 'waiting' : session.processing ? 'running' : 'idle'}>
              <span className="browser-phone-title">{session.title || 'Untitled session'}</span>
              <time>{timeLabel(session.updatedAt, active)}</time>
              {detail && <span className="browser-phone-detail">{detail}</span>}
            </button>
            {session.hasPendingInteractivePrompt && <WaitingPermission session={session} request={request} />}
          </div>;
        })}</div>}
      </section>;
    })}
    {hasOlder && !query.trim() && <button className="browser-phone-awm" type="button"
      disabled={loading} onClick={loadOlder}>Load older</button>}
  </div>;
}
