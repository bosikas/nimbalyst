import React, { useCallback, useEffect, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import type { BrowserHostSessionHistory } from '../../shared/browserHost';
import { PanelGutterBadgeBubble } from '../extensions/panels/PanelGutterBadgeBubble';
import type { PanelTool } from './browserRequest';
import { DesktopTickets } from './DesktopTickets';
import { useBrowserRefresh } from './useBrowserRefresh';
import { phonePanels, visibleSessions } from './BrowserPhone';

interface Destination {
  id: string;
  label: string;
  icon: string;
  panelId?: string;
}

// Scout is a route in the Desk panel. Keep its instance alive when switching
// between these two destinations, just like following a link inside the panel.
const scoutRoute = phonePanels.desk + '#manager';
const isScout = () => location.hash.split('?')[0] === '#manager';

// Explicit Desk navigation leaves Scout, but preserves an extension's own deep links.
export function openDesktopDesk(view: string, select: (id: string) => void) {
  if (isScout() || !location.hash) location.hash = 'workspace';
  if (view !== phonePanels.desk) select(phonePanels.desk);
}

function subscribeToRoute(notify: () => void) {
  window.addEventListener('hashchange', notify);
  return () => window.removeEventListener('hashchange', notify);
}

function ScoutCount({ tool }: { tool: PanelTool }) {
  const [count, setCount] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const reply = await tool<{ ok: boolean; openCount: number }>('awm.manager_state', { summaryOnly: true }, signal);
    return reply?.ok && Number.isSafeInteger(reply.openCount) ? reply.openCount : 0;
  }, [tool]);
  const error = useBrowserRefresh(load, setCount, 15000);
  return !error && count > 0 ? <span className="browser-host-waiting">{count}</span> : null;
}

export function DesktopNavigation({ workspace, panels, sessions, desk, backlog, openTicket, view, select, openSession, pdf, canGoBack, connectionControl, connectionError, children }: {
  workspace: string;
  desk?: PanelTool;
  backlog?: PanelTool;
  openTicket?: (key: string) => void;
  panels: Destination[];
  sessions?: BrowserHostSessionHistory;
  view: string;
  select: (id: string) => void;
  openSession: (id: string) => void;
  pdf: boolean;
  canGoBack: boolean;
  connectionControl?: React.ReactNode;
  connectionError?: string;
  children: React.ReactNode;
}) {
  const onScout = React.useSyncExternalStore(subscribeToRoute, isScout);
  const current = view === phonePanels.desk && onScout ? scoutRoute : view;
  const [tools, setTools] = useState(false);
  const [account, setAccount] = useState(false);
  const accountButton = React.useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const nav = React.useRef<HTMLElement>(null);
  const choices = React.useRef<HTMLDivElement>(null);
  const search = React.useRef<HTMLInputElement>(null);
  const toolsButton = React.useRef<HTMLButtonElement>(null);
  const visible = React.useMemo(() => visibleSessions(sessions), [sessions]);
  const waiting = visible.filter(s => s.hasPendingInteractivePrompt).length;
  const destinations = new Map(panels.map(p => [p.id, p]));
  const primary: Destination[] = [];
  function pin(id: string, label?: string, icon?: string) {
    const panel = destinations.get(id);
    if (!panel) return;
    primary.push({ ...panel, label: label ?? panel.label, icon: icon ?? panel.icon });
    destinations.delete(id);
  }
  pin(phonePanels.desk, 'Desk', 'inbox');
  primary.push({ id: 'sessions', label: 'Sessions', icon: 'forum' });
  pin(phonePanels.backlog);
  if (primary.some(panel => panel.id === phonePanels.desk)) {
    primary.push({ id: scoutRoute, label: 'Scout', icon: 'explore' });
  }
  pin('com.marius.prreview/pr-review');
  const more = [...destinations.values()];
  if (pdf) more.push({ id: 'pdf', label: 'PDF Viewer', icon: 'picture_as_pdf' });
  more.push({ id: 'automations', label: 'Automations', icon: 'schedule' },
    { id: 'installed', label: 'Installed extensions', icon: 'extension' });
  const selectedTool = more.find(item => item.id === view);
  const term = query.trim().toLowerCase();
  const matches = term ? [...primary, ...more].filter(item => item.label.toLowerCase().includes(term)) : [];
  const chats = term ? (sessions ?? []).filter(s =>
    !s.contextOnly && !s.isArchived && s.title?.toLowerCase().includes(term)) : [];
  const dismiss = useCallback(() => { setAccount(false); setTools(false); setQuery(''); }, []);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' ||
          event.altKey || event.shiftKey || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      dismiss();
      search.current?.focus();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [dismiss]);
  useEffect(dismiss, [current, dismiss]);
  const expanded = !!(tools || query || account);
  useEffect(() => {
    if (!expanded) return;
    function outside(event: PointerEvent) {
      if (!nav.current?.contains(event.target as Node)) dismiss();
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [expanded, dismiss]);
  function navigate(id: string) {
    if (tools || query) (tools ? toolsButton : search).current?.focus();
    dismiss();
    if (current === id) return;
    if (id === phonePanels.desk) return openDesktopDesk(view, select);
    if (id === scoutRoute) {
      location.hash = 'manager';
      if (view !== phonePanels.desk) select(phonePanels.desk);
      return;
    }
    select(id);
  }
  function showChat(id: string) {
    search.current?.focus();
    dismiss();
    openSession(id);
  }
  function destination({ id, label, icon, panelId }: Destination, inHeader = false) {
    return <button key={id} type="button" className="browser-host-destination" aria-label={label}
      title={label} aria-pressed={current === id} onClick={() => navigate(id)}>
      {!inHeader && <MaterialSymbol icon={icon} size={17} fill={current === id} />}
      <span className="browser-host-label">{label}</span>
      {inHeader && id === scoutRoute && desk && <ScoutCount tool={desk} />}
      {panelId && <PanelGutterBadgeBubble panelId={panelId} />}
      {id === 'sessions' && waiting > 0 && <span className="browser-host-waiting">{waiting}</span>}
    </button>;
  }
  return <nav ref={nav} className="browser-host-navigation" aria-label="Workspace views"
    onBlur={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) dismiss();
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (choices.current && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        const buttons = Array.from(choices.current.querySelectorAll('button'));
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        if (buttons.length && (index >= 0 || event.target === search.current || event.target === toolsButton.current)) {
          event.preventDefault();
          const next = index + (event.key === 'ArrowDown' ? 1 : -1);
          if (index === 0 && next < 0) (tools ? toolsButton : search).current?.focus();
          else buttons[next < 0 ? buttons.length - 1 : next % buttons.length].focus();
        }
      }
      if (event.key === 'Escape' && (expanded || event.target === search.current)) {
        event.preventDefault();
        event.stopPropagation();
        (account ? accountButton : tools ? toolsButton : search).current?.focus();
        dismiss();
      }
    }}>
    <div className="browser-host-topbar">
      {canGoBack && <button className="browser-host-back" type="button" aria-label="Go back"
        onClick={() => history.back()}><MaterialSymbol icon="arrow_back" size={18} /></button>}
      <strong className="browser-host-brand" title={workspace}>
        <img width={24} height={24} alt="" src="/phone-192.png" />
        <span>{workspace}</span>
      </strong>
      <div className="browser-host-tabs">
        {primary.map(item => destination(item, true))}
        <button type="button" className="browser-host-destination" ref={toolsButton} aria-label="Tools"
          aria-pressed={!!selectedTool} aria-expanded={tools} onClick={() => { dismiss(); setTools(!tools); }}>
          <span className="browser-host-label">{selectedTool?.label ?? 'Tools'}</span>
          <MaterialSymbol icon={tools ? 'expand_less' : 'expand_more'} size={15} />
        </button>
      </div>
      <label className="browser-host-search" title="Search workspace (Ctrl+K)">
        <MaterialSymbol icon="search" size={16} />
        <input type="search" maxLength={200} aria-label="Search workspace" aria-keyshortcuts="Control+k Meta+k" placeholder="Search workspace" ref={search}
          value={query} onChange={event => { setAccount(false); setTools(false); setQuery(event.target.value); }}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            if (matches.length) navigate(matches[0].id);
            else if (chats.length) showChat(chats[0].id);
            else choices.current?.querySelector('button')?.click();
          }} />
      </label>
      {children}
      {connectionControl && <button className="browser-host-account" ref={accountButton} type="button"
        aria-label="Workspace connection" aria-expanded={account} title={workspace}
        data-connected={!!sessions && !connectionError} onClick={() => { dismiss(); setAccount(!account); }}>
        <MaterialSymbol icon="person" size={18} />
      </button>}
    </div>
    {account && <div className="browser-host-choices">
      <strong>{workspace}</strong>{connectionControl}
    </div>}
    {(tools || term) && <div className="browser-host-choices" ref={choices} aria-label={tools ? 'Workspace tools' : 'Search results'}>
      {(tools ? more : matches).map(item => destination(item))}
      {chats.map(session => <button key={session.id} type="button" className="browser-host-destination"
        aria-label={session.title} onClick={() => showChat(session.id)}>
        <MaterialSymbol icon="chat" size={16} /><span>{session.title}</span>
      </button>)}
      {term && backlog && <DesktopTickets key={term} tool={backlog} query={query.trim()}
        openItem={openTicket && (key => { dismiss(); openTicket(key); })}
        open={() => navigate(phonePanels.backlog)} />}
      {!tools && !backlog && !matches.length && !chats.length && <span role="status">No matching views or sessions</span>}
    </div>}
  </nav>;
}
