import React, { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getBaseThemeColors } from '@nimbalyst/runtime/editor/themes/palette';
import type { PanelSessionTranscriptProps } from '@nimbalyst/extension-sdk';
import type { BrowserHostExtension, BrowserHostInfo, BrowserHostSessionHistory } from '../../shared/browserHost';
import { CSS_VAR_MAP } from '../utils/themeCssVars';
import { createPanelHostComponents } from '../extensions/panels/panelHostComponents';
import { BrowserWorkspaceViews } from './BrowserExtensions';
import { PhoneIcon, phonePanels } from './BrowserPhone';
import { PhoneAlerts } from './PhoneAlerts';
import { request, useWorkspaceBridge } from './browserRequest';
import { nextBrowserObservation } from './browserObservation';
import { useBrowserRefresh } from './useBrowserRefresh';
import type { PanelRequest } from './BrowserPanel';

const Chat = lazy(() => import('./BrowserDesktop').then(module => ({ default: module.PhoneChat })));
const FileView = lazy(() => import('./BrowserFileView'));

// Start discovery alongside authentication. Only warm an enabled panel's code.
// Storage reads and actions always go through the mounted panel's own request.
export function workspaceRequest(token: string, phone: boolean, signal?: AbortSignal): PanelRequest {
  const warm = new Map<string, Promise<Response>>();
  function start(path: string) {
    const response = request(token, path, { signal });
    warm.set(path, response);
    void response.catch(() => warm.delete(path));
    return response;
  }
  if (phone) {
    void start('/extensions').then(async response => {
      const installed: BrowserHostExtension[] = await response.clone().json();
      if (signal?.aborted || location.hash) return;
      const desk = installed.find(ext => ext.enabled && ext.panels?.some(p => ext.id + '/' + p.id === phonePanels.desk));
      if (desk) start('/extensions/' + encodeURIComponent(desk.id) + '/panel?view=phone');
    }).catch(() => { /* Discovery reports its own error when mounted. */ });
  }
  return (path, init) => {
    const response = warm.get(path);
    if (!response || init?.method || init?.headers) return request(token, path, init);
    warm.delete(path);
    return response;
  };
}

type Page = { sessions: BrowserHostSessionHistory; hasOlder: boolean; waiting: number };

export function usePhoneHistory(send: PanelRequest, revision: number) {
  const [selection, setSelection] = useState<{ chat?: string }>();
  const [days, setDays] = useState(1);
  const [search, searchAll] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const [page, setPage] = useState<Page & { path: string; observedAt: number; all: boolean }>();
  const tag = useRef<{ path: string; value: string } | undefined>(undefined);
  const onSessions = useCallback((visible: boolean, chat?: string) => {
    setSelection(visible ? { chat } : undefined);
    if (!visible) searchAll(false);
  }, []);
  const path = '/session-history?view=phone&' + (selection
    ? 'days=' + (search ? 'all' : days) + (selection.chat ? '&selected=' + encodeURIComponent(selection.chat) : '')
    : 'count=1');
  const load = useCallback(async (signal: AbortSignal) => {
    const observedAt = nextBrowserObservation();
    const headers = tag.current?.path === path ? { 'if-none-match': tag.current.value } : undefined;
    const response = await send(path, { signal, headers });
    if (response.status === 304) return null;
    return { data: await response.json() as Page, path, observedAt, all: search, etag: response.headers.get('etag') };
  }, [path, search, send]);
  const apply = useCallback((result: Awaited<ReturnType<typeof load>>) => {
    if (!result) return;
    const { data, path, etag, observedAt, all } = result;
    setWaiting(data.waiting);
    if (data.sessions) {
      tag.current = etag ? { path, value: etag } : undefined;
      setPage({ ...data, path, observedAt, all });
    }
  }, []);
  const error = useBrowserRefresh(load, apply, 3000, revision);
  return {
    onSessions, waiting, error, searchAll, hasOlder: page?.hasOlder,
    history: page?.all && !search ? undefined : page?.sessions, observedAt: page?.observedAt,
    loadOlder: () => setDays(n => n + 1), loading: page?.path !== path && !error,
  };
}

function PanelChat({ sessionId, ...props }: PanelSessionTranscriptProps & {
  workspacePath: string; token: string; onOpenFile: (path: string) => void;
}) {
  return <Suspense fallback={<p role="status">Loading session…</p>}>
    <Chat key={sessionId} id={sessionId} {...props} />
  </Suspense>;
}

export function PhoneWorkspace({ token, info, send, disconnect }: {
  token: string; info: BrowserHostInfo; send: PanelRequest; disconnect: () => void;
}) {
  const workspacePath = info.workspacePath ?? '';
  const [file, setFile] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const history = usePhoneHistory(send, revision);
  const { workspaceCommand, registerPanelBridge } = useWorkspaceBridge(send, refresh);
  const components = useMemo(() => createPanelHostComponents(PanelChat, {
    token, workspacePath, onOpenFile: setFile,
  }), [token, workspacePath]);
  // BrowserWorkspaceViews owns the phone chat selection and Back stack.
  const openSession = useCallback(() => {}, []);

  useLayoutEffect(() => {
    document.title = info.workspaceName + ' – Nimbalyst';
    const { theme = 'system', contribution } = info.appearance ?? {};
    const preference = window.matchMedia('(prefers-color-scheme: dark)');
    const root = document.documentElement;
    function apply() {
      const id = theme === 'system' || theme === 'auto' ? (preference.matches ? 'dark' : 'light') : theme;
      const registered = contribution?.theme;
      const dark = registered?.isDark ?? id === 'dark';
      const colors = { ...getBaseThemeColors(dark), ...registered?.colors };
      root.dataset.theme = id;
      root.classList.toggle('dark-theme', dark);
      root.classList.toggle('light-theme', !dark);
      for (const [key, name] of Object.entries(CSS_VAR_MAP)) {
        const color = colors[key as keyof typeof colors];
        if (color) root.style.setProperty(name, color);
      }
    }
    apply();
    preference.addEventListener('change', apply);
    return () => {
      preference.removeEventListener('change', apply);
      document.title = 'Nimbalyst';
    };
  }, [info]);

  return <main className="browser-host-workspace">
    <BrowserWorkspaceViews request={send} workspacePath={workspacePath} openSession={openSession}
      onOpenFile={setFile} components={components} registerPanelBridge={registerPanelBridge}
      pdfName={null} pdf={null} connectionControl={
        <button className="browser-host-disconnect" type="button" onClick={disconnect}
          aria-label={'Disconnect from ' + info.workspaceName}><PhoneIcon name="disconnect" /></button>
      }
      phoneSessions={{
        ...history,
        alerts: info.phonePush && <PhoneAlerts request={send} />,
        create: async () => {
          const result = await workspaceCommand('sessions:create');
          if (!result?.success || !result.id) throw new Error('Could not create session');
          return result.id;
        },
        render: id => <Suspense fallback={<p role="status">Loading session…</p>}>
          <Chat key={id} id={id} workspacePath={workspacePath} token={token}
            onOpenFile={setFile} history={history.history} observedAt={history.observedAt} />
        </Suspense>,
      }}>{null}</BrowserWorkspaceViews>
    {file && <Suspense fallback={null}><FileView key={file} path={file} request={send}
      onClose={() => setFile(null)} /></Suspense>}
  </main>;
}
