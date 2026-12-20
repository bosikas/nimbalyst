import { TranscriptHistory } from '@nimbalyst/runtime/ui/AgentTranscript/TranscriptHistory';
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
  activeSessionIdAtom, sessionDraftHydratedAtom, sessionDraftInputAtom, sessionDraftAttachmentsAtom, updateSessionStoreAtom, sessionHasPendingInteractivePromptAtom, sessionListWorkspaceAtom,
  sessionRegistryAtom, showArchivedSessionsAtom,
} from '../store/atoms/sessions';
import type { ChatAttachment } from '@nimbalyst/runtime/ai/server/types';
import { browserPromptImageLimit } from '../../shared/browserHost';
import type { BrowserAntigravityChallenge, BrowserHostInfo, BrowserHostPromptReceipt, BrowserHostSession, BrowserTranscriptPage, BrowserHostSessionHistory } from '../../shared/browserHost';
import { getTheme, registerThemeContribution } from '@nimbalyst/runtime';
import { applyThemeToDOM } from '../hooks/useTheme';
import { BrowserWorkspaceViews } from './BrowserExtensions';
import { usePhoneWidth } from './BrowserPhone';
import BrowserFileView from './BrowserFileView';
import { BrowserAntigravitySignIn } from './BrowserAntigravitySignIn';
import { useBrowserRefresh } from './useBrowserRefresh';
import {
  applyBrowserActivity, applyBrowserTranscript, mergeBrowserPage, nextBrowserObservation, selectBrowserSession,
  settleBrowserPrompt, showBrowserPrompt, watchBrowserDraft,
} from './browserSessionState';
import '../index.css';
import '../styles/components.css';
import './browserHost.css';
import './desktopSessions.css';
import { NIMBALYST_DEVELOPMENT_PROFILE } from '@nimbalyst/runtime/ai/sessionInstructions';
import type { SessionCreationValues } from '../components/AgenticCoding/SessionPolicyControls';
import type { Draft, DraftProfile } from './DesktopSessionDraft';
import { SessionModelControls, useComposerOptions, type ComposerSettings } from './DesktopModelControls';

const DesktopSessionDraft = lazy(() => import('./DesktopSessionDraft'));
const emptyDraft = (): Draft => ({ prompt: '', images: [], settings: {} });

function creationSettings(profile: DraftProfile, { settings, policy }: Draft) {
  if (profile === 'custom') return { ...policy, ...settings, development: false };
  if (profile === 'development') return {
    ...settings, development: true,
    generateSummary: policy?.generateSummary,
    autoArchiveAfterMinutes: policy?.autoArchiveAfterMinutes,
  };
  return { ...settings, development: false };
}

const ComposerContext = React.createContext<{
  catalog: ReturnType<typeof useComposerOptions>;
  command: ReturnType<typeof useWorkspaceBridge>['workspaceCommand'];
} | null>(null);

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
function promptBody(prompt: string, attachments: ChatAttachment[]) {
  if (attachments.length > 10 || attachments.reduce((total, attachment) => total + attachment.size, 0) > browserPromptImageLimit) {
    throw new Error('Send up to 10 images totaling 20 MB or less');
  }
  const images = attachments.map(({ filename, mimeType, thumbnail }) => ({
    filename, mimeType, base64: thumbnail?.split(',', 2)[1],
  }));
  return images.length ? { prompt, images } : { prompt };
}

const recentTranscripts = new Map<string, {
  etag: string | null;
  hasOlder: boolean;
  snapshot: BrowserHostSession & { workspacePath: string };
}>();

function Session({ token, id, workspacePath, collapseTranscript, className, onOpenFile, phone = false }: {
  token: string; id: string; workspacePath: string; collapseTranscript?: boolean; className?: string;
  phone?: boolean;
  onOpenFile: (path: string) => void;
}) {
  const composer = React.useContext(ComposerContext);
  const [saving, setSaving] = useState(false);
  const cacheKey = JSON.stringify([token, workspacePath, id]);
  const cached = React.useRef(recentTranscripts.get(cacheKey));
  const [loaded, setLoaded] = useState(!!cached.current);
  const [hasOlder, setHasOlder] = useState(cached.current?.hasOlder ?? false);
  const older = React.useRef(false);
  const [antigravityAuthRequired, setAntigravityAuthRequired] = useState(cached.current?.snapshot.antigravityAuthRequired === true);
  const [signedIn, setSignedIn] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [refresh, setRefresh] = useState(0);
  const history = React.useMemo(() => ({
    sessionId: id,
    loadOlder: hasOlder ? () => {
      if (older.current) return;
      older.current = true;
      setRefresh(value => value + 1);
    } : undefined,
  }), [id, hasOlder]);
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
    const cursor = previous?.snapshot.messages[0]?.id ?? 'latest';
    const query = '?window=' + cursor + (older.current ? '&older=1' : '');
    const response = await request(token, path + query, { signal, headers });
    if (response.status === 304 && previous) return { ...previous, observedAt, unchanged: true };
    const { hasOlder, order, messages, ...data } = await response.json() as BrowserTranscriptPage;
    return {
      observedAt,
      unchanged: false,
      hasOlder,
      etag: response.headers.get('etag'),
      snapshot: {
        ...data,
        workspacePath,
        messages: mergeBrowserPage({ messages, order }, previous?.snapshot.messages),
      },
    };
  }, [token, path, workspacePath]);
  const updateSnapshot = React.useCallback(({ snapshot, etag, hasOlder, observedAt, unchanged }: Awaited<ReturnType<typeof loadSession>>) => {
    older.current = false;
    setHasOlder(hasOlder);
    cached.current = { snapshot, etag, hasOlder };
    recentTranscripts.delete(cacheKey);
    recentTranscripts.set(cacheKey, cached.current);
    if (recentTranscripts.size > 8) recentTranscripts.delete(recentTranscripts.keys().next().value!);
    if (!store.get(sessionDraftHydratedAtom(id))) {
      store.set(sessionDraftInputAtom(id), snapshot.draftInput ?? '');
      store.set(sessionDraftHydratedAtom(id), true);
    }
    applyBrowserTranscript(snapshot, observedAt, unchanged);
    applyBrowserActivity(id, snapshot.processing, observedAt);
    setAntigravityAuthRequired(snapshot.antigravityAuthRequired === true);
    setLoaded(true);
  }, [id, cacheKey]);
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

  async function changeSettings(patch: ComposerSettings) {
    if (!composer || saving) return;
    const { model, mode, ...metadata } = patch;
    const updates = model ? { model } : mode ? { mode } : {
      metadata: 'thinkingMode' in metadata ? { thinkingMode: metadata.thinkingMode ?? null } : metadata,
    };
    setSaving(true);
    try {
      await composer.command('sessions:update-metadata', id, updates);
      store.set(updateSessionStoreAtom, { sessionId: id, updates });
      setFeedback('');
      setRefresh(previous => previous + 1);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Could not change session settings');
    } finally {
      setSaving(false);
    }
  }

  async function submit(prompt: string, attachments: ChatAttachment[] = []) {
    const optimisticId = showBrowserPrompt(id, prompt);
    try {
      const response = await mutate('prompt', promptBody(prompt, attachments));
      const { receipt } = await response.json() as { receipt?: BrowserHostPromptReceipt };
      settleBrowserPrompt(id, optimisticId, receipt);
      setSignedIn(false);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Session request failed');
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
        <TranscriptHistory.Provider value={history}>
          <AgentSessionPanel sessionId={id} workspacePath={workspacePath} collapseTranscript={collapseTranscript}
            onFileClick={onOpenFile}
            browserSession={{
              phone,
              desktopComposer: !phone && composer ? {
                saving,
                controls: openRequest => <SessionModelControls sessionId={id} openRequest={openRequest} busy={saving}
                  options={composer.catalog.options} change={changeSettings} />,
              } : undefined,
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
        </TranscriptHistory.Provider>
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
      <Session key={props.id} {...props} phone />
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
  const [drafts, setDrafts] = useState<Record<DraftProfile, Draft>>(() => ({
    standard: emptyDraft(), development: emptyDraft(), custom: emptyDraft(),
  }));
  const [profile, setProfile] = useState<DraftProfile | null>(null);
  const draftActive = React.useRef(false);
  const [starting, setStarting] = useState(false);
  const [draftError, setDraftError] = useState('');
  const restoreSession = React.useCallback((id: string | undefined, draft: DraftProfile | null) => {
    draftActive.current = !!draft;
    if (draft) store.set(activeSessionIdAtom, null);
    setProfile(draft);
    setDraftError('');
    if (id !== undefined) setSelected(id);
  }, []);
  const openSession = React.useCallback((id: string) => restoreSession(id, null), [restoreSession]);
  const selectProfile = React.useCallback((next: DraftProfile, policy?: Partial<SessionCreationValues>) => {
    if (starting) return;
    draftActive.current = true;
    if (policy) setDrafts(previous => ({ ...previous, [next]: { ...previous[next], policy } }));
    store.set(activeSessionIdAtom, null);
    setDraftError('');
    setProfile(next);
  }, [starting]);
  const createSession = React.useCallback((policy?: Partial<SessionCreationValues>) => {
    if (!policy) return selectProfile('standard');
    selectProfile(policy.instructionFile === NIMBALYST_DEVELOPMENT_PROFILE ? 'development' : 'custom', policy);
  }, [selectProfile]);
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
  const [collapsed, setCollapsed] = useState(false);
  const sessionId = selected;
  const workstreamId = sessionId ? sessionSelectionRootId(sessionId, store.get(sessionRegistryAtom)) : undefined;
  const loadPdf = React.useCallback(async () => (await request(token, '/pdf')).arrayBuffer(), [token]);
  const extensionRequest = React.useCallback((path: string, init?: RequestInit) => request(token, path, init), [token]);
  const { workspaceCommand, registerPanelBridge } = useWorkspaceBridge(extensionRequest, refreshHistory);
  const catalog = useComposerOptions(workspaceCommand);
  async function startSession() {
    if (starting || !profile) return;
    const draft = drafts[profile];
    if (!draft.prompt.trim()) return;
    setStarting(true);
    setDraftError('');
    try {
      const body = promptBody(draft.prompt.trim(), draft.images);
      const result = await workspaceCommand('sessions:create', creationSettings(profile, draft));
      const id = result.id;
      if (!id) throw new Error('Could not create session');
      let promptError = '';
      try {
        await extensionRequest('/sessions/' + encodeURIComponent(id) + '/prompt', postJson(body));
      } catch (cause) {
        // Creation succeeded. Keep the unsent prompt on that session for retry.
        store.set(sessionDraftInputAtom(id), draft.prompt);
        store.set(sessionDraftAttachmentsAtom(id), draft.images);
        store.set(sessionDraftHydratedAtom(id), true);
        promptError = cause instanceof Error ? cause.message : 'Could not send first prompt';
      }
      setDrafts(previous => ({ ...previous, [profile]: emptyDraft() }));
      if (draftActive.current) openSession(id);
      if (promptError) setDraftError(promptError);
    } catch (cause) {
      setDraftError(cause instanceof Error ? cause.message : 'Could not create session');
    } finally {
      setStarting(false);
    }
  }
  const listToggle = React.useMemo(() => (
    <button type="button" className="browser-host-toggle" aria-controls="browser-session-list"
      aria-expanded={!collapsed} aria-label={collapsed ? 'Show session list' : 'Hide session list'}
      onClick={() => setCollapsed(!collapsed)}>
      <MaterialSymbol icon={collapsed ? 'left_panel_open' : 'left_panel_close'} size={18} />
    </button>
  ), [collapsed]);
  return (
    <ComposerContext.Provider value={{ catalog, command: workspaceCommand }}>
    <main className="browser-host-workspace">
      <BrowserWorkspaceViews request={extensionRequest} pdfName={info.pdfName}
        workspacePath={workspacePath} workspaceName={info.workspaceName} sessionHistory={sessions} connectionError={error} selectedSession={selected} filePath={filePath}
        draftProfile={profile} restoreSession={restoreSession}
        openSession={openSession} onOpenFile={setFilePath} components={panelComponents}
        connectionControl={
          <button className="browser-host-disconnect" type="button" onClick={disconnect}
            title={`Disconnect from ${info.workspaceName}`} aria-label={`Disconnect from ${info.workspaceName}`}>
            <MaterialSymbol icon="link_off" size={18} /> Disconnect
          </button>
        }
        registerPanelBridge={registerPanelBridge} pdf={info.pdfName ? (
          <Suspense fallback={<p role="status">Loading PDF Viewer…</p>}>
            <BrowserPdf fileName={info.pdfName} loadPdf={loadPdf} />
          </Suspense>
        ) : null}>
        <div className="browser-host-sessions" data-collapsed={collapsed}>
          {collapsed && listToggle}
          <aside id="browser-session-list" hidden={collapsed} className="browser-host-session-history" aria-label="Sessions">
            {error && <p role="status">{error}</p>}
            {!sessions && !error && <p role="status">Loading sessions…</p>}
            {sessions && <Suspense fallback={<p role="status">Loading sessions…</p>}>
              <BrowserSessionHistory openSession={openSession} refresh={refreshHistory} createSession={createSession}
                customOptions={drafts.custom.policy} listToggle={listToggle} />
            </Suspense>}
          </aside>
          {(draftError || catalog.error) && <p role="alert" className="browser-host-history-error">{draftError || catalog.error}</p>}
          {profile ? (
            <Suspense fallback={<p role="status">Loading draft…</p>}>
              <DesktopSessionDraft key={profile} profile={profile} selectProfile={selectProfile}
                hasCustom={!!drafts.custom.policy} draft={drafts[profile]}
                update={change => setDrafts(previous => ({
                  ...previous, [profile]: { ...previous[profile], ...change(previous[profile]) },
                }))}
                options={catalog.options} busy={starting} cancel={() => openSession(selected)}
                prepareImageAttachment={prepareImageAttachment} start={startSession} />
            </Suspense>
          ) : sessionId && workstreamId && (
            <Suspense fallback={<p role="status">Loading session…</p>}>
              <BrowserWorkstream key={workstreamId} workstreamId={workstreamId}
                selected={sessionId} onSelect={openSession} onCommand={workspaceCommand}
                renderSession={(id) => <Session key={id} token={token} id={id} workspacePath={workspacePath}
                  onOpenFile={setFilePath} />} />
            </Suspense>
          )}
        </div>
      </BrowserWorkspaceViews>
      {filePath && <BrowserFileView key={filePath} request={extensionRequest} path={filePath}
        onClose={() => history.back()} />}
    </main>
    </ComposerContext.Provider>
  );
}
