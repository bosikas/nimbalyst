import React, { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import type { PanelSessionTranscriptProps } from '@nimbalyst/extension-sdk';
import { request, postJson, useWorkspaceBridge } from './browserRequest';
import { Provider, useAtomValue } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { sessionSelectionRootId } from '../components/AgenticCoding/sessionTreeModel';
import { DialogProvider } from '../contexts/DialogContext';
import { createPanelHostComponents } from '../extensions/panels/panelHostComponents';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { activeWorkspacePathAtom } from '../store/atoms/openProjects';
import {
  activeSessionIdAtom, sessionDraftHydratedAtom, sessionDraftInputAtom, sessionHasPendingInteractivePromptAtom, sessionListWorkspaceAtom,
  sessionRegistryAtom, showArchivedSessionsAtom,
} from '../store/atoms/sessions';
import type { ChatAttachment } from '@nimbalyst/runtime/ai/server/types';
import { browserPromptImageLimit } from '../../shared/browserHost';
import type { BrowserAntigravityChallenge, BrowserHostInfo, BrowserHostPromptReceipt, BrowserHostSession, BrowserHostSessionHistory } from '../../shared/browserHost';
import { getTheme, registerThemeContribution } from '@nimbalyst/runtime';
import { applyThemeToDOM } from '../hooks/useTheme';
import { BrowserWorkspaceViews } from './BrowserExtensions';
import { usePhoneWidth } from './BrowserPhone';
import BrowserFileView from './BrowserFileView';
import { BrowserAntigravitySignIn } from './BrowserAntigravitySignIn';
import { useBrowserRefresh } from './useBrowserRefresh';
import {
  applyBrowserActivity, applyBrowserTranscript, hydrateBrowserTranscript, nextBrowserObservation, selectBrowserSession,
  settleBrowserPrompt, showBrowserPrompt, watchBrowserDraft,
} from './browserSessionState';
import '../index.css';
import '../styles/components.css';
import './browserHost.css';

const AgentSessionPanel = lazy(async () => {
  const [session, inspection] = await Promise.all([
    import('../components/AgentMode/AgentSessionPanel'),
    import('../components/UnifiedAI/ContextInspectionDialog'),
  ]);
  inspection.registerContextInspectionDialog();
  return { default: session.AgentSessionPanel };
});
const BrowserPdf = lazy(() => import('./BrowserPdf'));
const BrowserSessionHistory = lazy(() => import('./BrowserSessionHistory'));
const BrowserWorkstream = lazy(() => import('./BrowserWorkstream'));

function Session({ token, id, workspacePath, collapseTranscript, className, onOpenFile, phone = false }: {
  token: string; id: string; workspacePath: string; collapseTranscript?: boolean; className?: string;
  phone?: boolean;
  onOpenFile: (path: string) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [antigravityAuthRequired, setAntigravityAuthRequired] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [refresh, setRefresh] = useState(0);
  const cached = React.useRef<{
    etag: string | null;
    snapshot: BrowserHostSession & { workspacePath: string };
  }>(null);
  const path = '/sessions/' + encodeURIComponent(id);
  useLayoutEffect(() => {
    if (!phone) return;
    store.set(activeSessionIdAtom, id);
    return () => { if (store.get(activeSessionIdAtom) === id) store.set(activeSessionIdAtom, null); };
  }, [phone, id]);
  const loadSession = React.useCallback(async (signal: AbortSignal) => {
    const observedAt = nextBrowserObservation();
    const previous = cached.current;
    const headers = previous?.etag ? { 'if-none-match': previous.etag } : undefined;
    const response = await request(token, path, { signal, headers });
    if (response.status === 304 && previous) return { ...previous, observedAt, unchanged: true };
    const data = await response.json() as BrowserHostSession;
    return {
      observedAt,
      unchanged: false,
      etag: response.headers.get('etag'),
      snapshot: {
        ...data,
        workspacePath,
        messages: hydrateBrowserTranscript(data.messages, phone),
      },
    };
  }, [token, path, workspacePath]);
  const updateSnapshot = React.useCallback(({ snapshot, etag, observedAt, unchanged }: Awaited<ReturnType<typeof loadSession>>) => {
    cached.current = { snapshot, etag };
    if (!store.get(sessionDraftHydratedAtom(id))) {
      store.set(sessionDraftInputAtom(id), snapshot.draftInput ?? '');
      store.set(sessionDraftHydratedAtom(id), true);
    }
    applyBrowserTranscript(snapshot, observedAt, unchanged);
    applyBrowserActivity(id, snapshot.processing, observedAt);
    setAntigravityAuthRequired(snapshot.antigravityAuthRequired === true);
    setLoaded(true);
  }, [id]);
  const mutate = React.useCallback(async (action: string, input?: unknown) => {
    try {
      const response = await request(token, path + '/' + action, postJson(input ?? {}));
      setFeedback('');
      return response;
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Session request failed');
      throw err;
    }
  }, [token, path, phone]);
  useEffect(() => watchBrowserDraft(id, async (draft) => { await mutate('draft', { draft }); }), [id, mutate]);
  const error = useBrowserRefresh(loadSession, updateSnapshot, 3000, refresh);

  async function prepareImageAttachment(file: File): Promise<ChatAttachment> {
    if (!file.type.startsWith('image/') || !file.size || file.size > browserPromptImageLimit) {
      throw new Error('Choose an image up to 20 MB');
    }
    const thumbnail = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    return {
      id: Date.now() + '-' + Math.random().toString(36).slice(2),
      filename: file.name,
      filepath: '',
      mimeType: file.type,
      size: file.size,
      type: 'image',
      thumbnail,
      addedAt: Date.now(),
    };
  }

  async function submit(prompt: string, attachments: ChatAttachment[] = []) {
    if (attachments.length > 10 || attachments.reduce((total, attachment) => total + attachment.size, 0) > browserPromptImageLimit) {
      const error = 'Send up to 10 images totaling 20 MB or less';
      setFeedback(error);
      throw new Error(error);
    }
    const optimisticId = showBrowserPrompt(id, prompt);
    try {
      const images = attachments.map(({ filename, mimeType, thumbnail }) => ({
        filename, mimeType, base64: thumbnail?.split(',', 2)[1],
      }));
      const response = await mutate('prompt', images.length ? { prompt, images } : { prompt });
      const { receipt } = await response.json() as { receipt?: BrowserHostPromptReceipt };
      settleBrowserPrompt(id, optimisticId, receipt);
      setSignedIn(false);
    } catch (error) {
      settleBrowserPrompt(id, optimisticId);
      throw error;
    } finally {
      setRefresh((previous) => previous + 1);
    }
  }

  if (!loaded) return <p role="status">{error || 'Loading session…'}</p>;
  return (
    <section className={className ? `browser-host-session ${className}` : 'browser-host-session'}>
      {(antigravityAuthRequired || signedIn) && <BrowserAntigravitySignIn
        signedIn={signedIn}
        start={async () => {
          const response = await request(token, path + '/antigravity-login', postJson({}));
          return await response.json() as BrowserAntigravityChallenge;
        }}
        finish={async (id, code) => {
          await request(token, path + '/antigravity-login/complete', postJson({ id, code }));
          setSignedIn(true);
          setRefresh((previous) => previous + 1);
        }} />}
      <Suspense fallback={<p role="status">Loading session…</p>}>
        <AgentSessionPanel sessionId={id} workspacePath={workspacePath} collapseTranscript={collapseTranscript}
          onFileClick={onOpenFile}
          browserSession={{
            phone,
            submit,
            prepareImageAttachment,
            interrupt: async () => {
              await mutate('interrupt');
              setRefresh((previous) => previous + 1);
            },
            sendQueuedPromptNow: async (promptId) => {
              await request(token, path + '/send-now', postJson({ promptId }));
              setRefresh((previous) => previous + 1);
            },
            error: feedback || error,
          }} />
      </Suspense>
    </section>
  );
}

function PanelSession({ token, workspacePath, sessionId, ...props }:
  PanelSessionTranscriptProps & { token: string; workspacePath: string; onOpenFile: (path: string) => void }) {
  const phone = usePhoneWidth();
  return <Session key={sessionId} phone={phone} token={token} id={sessionId} workspacePath={workspacePath} {...props} />;
}

type WorkspaceProps = { token: string; info: BrowserHostInfo; disconnect: () => void };

export default function DesktopWorkspace(props: WorkspaceProps) {
  return <Provider store={store}>
    <DialogProvider workspacePath={props.info.workspacePath}>
      <Workspace {...props} />
    </DialogProvider>
  </Provider>;
}

function syncHistory(snapshot: BrowserHostSessionHistory, observedAt: number, workspacePath: string) {
  store.set(activeWorkspacePathAtom, workspacePath);
  store.set(sessionListWorkspaceAtom, workspacePath);
  store.set(sessionRegistryAtom, new Map(snapshot.map((session) => [session.id, session])));
  for (const session of snapshot) {
    store.set(sessionHasPendingInteractivePromptAtom(session.id), session.hasPendingInteractivePrompt === true);
    applyBrowserActivity(session.id, session.processing, observedAt);
  }
}

export function PhoneChat({ history, observedAt, ...props }: React.ComponentProps<typeof Session> & {
  history?: BrowserHostSessionHistory; observedAt?: number;
}) {
  useLayoutEffect(() => {
    syncHistory(history ?? [], observedAt ?? 0, props.workspacePath);
  }, [history, observedAt, props.workspacePath]);
  return <Provider store={store}>
    <DialogProvider workspacePath={props.workspacePath}>
      <Session {...props} phone />
    </DialogProvider>
  </Provider>;
}

function Workspace({ token, info, disconnect }: { token: string; info: BrowserHostInfo; disconnect: () => void }) {
  const workspacePath = info.workspacePath ?? '';
  const [filePath, setFilePath] = useState<string | null>(null);
  useEffect(() => {
    document.title = `${info.workspaceName} – Nimbalyst`;
    return () => { document.title = 'Nimbalyst'; };
  }, [info.workspaceName]);
  useEffect(() => {
    const appearance = info.appearance;
    const theme = appearance?.theme ?? 'system';
    const contribution = appearance?.contribution;
    if (contribution && !getTheme(theme)) {
      registerThemeContribution(contribution.extensionId, contribution.theme);
    }
    const preference = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => void applyThemeToDOM(theme);
    apply();
    if (theme === 'system' || theme === 'auto') preference.addEventListener('change', apply);
    return () => {
      preference.removeEventListener('change', apply);
      void applyThemeToDOM('system');
    };
  }, [info.appearance]);
  const [sessions, setSessions] = useState<BrowserHostSessionHistory>();
  const [revision, setRevision] = useState(0);
  const showArchived = useAtomValue(showArchivedSessionsAtom, { store });
  const historyPath = showArchived ? '/session-history' : '/session-history?view=active';
  const historyTag = React.useRef<string | null>(null);
  const refreshHistory = React.useCallback(() => {
    historyTag.current = null;
    setRevision((value) => value + 1);
  }, []);
  const [selected, setSelected] = useState('');
  const panelComponents = React.useMemo(() => createPanelHostComponents(PanelSession, {
    token, workspacePath, onOpenFile: setFilePath,
  }), [token, workspacePath]);
  const loadSessions = React.useCallback(async (signal: AbortSignal) => {
    const observedAt = nextBrowserObservation();
    const headers = historyTag.current ? { 'if-none-match': historyTag.current } : undefined;
    const response = await request(token, historyPath, { signal, headers });
    if (response.status === 304) return null;
    return { observedAt, snapshot: await response.json() as BrowserHostSessionHistory, etag: response.headers.get('etag') };
  }, [token, historyPath]);
  const applyHistory = React.useCallback((result: Awaited<ReturnType<typeof loadSessions>>) => {
    if (!result) return;
    const { snapshot, observedAt, etag } = result;
    historyTag.current = etag;
    syncHistory(snapshot, observedAt, workspacePath);
    setSelected((previous) => selectBrowserSession(previous, snapshot));
    setSessions(snapshot);
  }, [workspacePath]);
  const error = useBrowserRefresh(loadSessions, applyHistory, 3000, revision);
  const sessionId = selected;
  const workstreamId = sessionId ? sessionSelectionRootId(sessionId, store.get(sessionRegistryAtom)) : undefined;
  const loadPdf = React.useCallback(async () => (await request(token, '/pdf')).arrayBuffer(), [token]);
  const extensionRequest = React.useCallback((path: string, init?: RequestInit) => request(token, path, init), [token]);
  const { workspaceCommand, registerPanelBridge } = useWorkspaceBridge(extensionRequest, refreshHistory);
  return (
    <main className="browser-host-workspace">
      <BrowserWorkspaceViews request={extensionRequest} pdfName={info.pdfName}
        workspacePath={workspacePath} openSession={setSelected} onOpenFile={setFilePath} components={panelComponents}
        connectionControl={
          <button className="browser-host-disconnect" type="button" onClick={disconnect}
            title={`Disconnect from ${info.workspaceName}`} aria-label={`Disconnect from ${info.workspaceName}`}>
            <MaterialSymbol icon="link_off" size={20} />
          </button>
        }
        registerPanelBridge={registerPanelBridge} pdf={info.pdfName ? (
          <Suspense fallback={<p role="status">Loading PDF Viewer…</p>}>
            <BrowserPdf fileName={info.pdfName} loadPdf={loadPdf} />
          </Suspense>
        ) : null}>
        <div className="browser-host-sessions">
          <aside className="browser-host-session-history" aria-label="Sessions">
            {error && <p role="status">{error}</p>}
            {!sessions && !error && <p role="status">Loading sessions…</p>}
            {sessions && <Suspense fallback={<p role="status">Loading sessions…</p>}>
              <BrowserSessionHistory openSession={setSelected} refresh={refreshHistory} request={extensionRequest} />
            </Suspense>}
          </aside>
          {sessionId && workstreamId && (
            <Suspense fallback={<p role="status">Loading session…</p>}>
              <BrowserWorkstream key={workstreamId} workstreamId={workstreamId}
                selected={sessionId} onSelect={setSelected} onCommand={workspaceCommand}
                renderSession={(id) => <Session key={id} token={token} id={id} workspacePath={workspacePath}
                  onOpenFile={setFilePath} />} />
            </Suspense>
          )}
        </div>
      </BrowserWorkspaceViews>
      {filePath && <BrowserFileView key={filePath} request={extensionRequest} path={filePath}
        onClose={() => setFilePath(null)} />}
    </main>
  );
}
