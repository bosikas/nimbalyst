import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'jotai';
import type { BrowserAntigravityChallenge, BrowserHostRailStatus, BrowserOpenCodeChallenge, BrowserOpenCodeLoginStatus, BrowserUsageProvider } from '../../shared/browserHost';
import { UsagePopoverPosition } from '../components/common/UsageRing';
import { ClaudeUsageIndicator } from '../components/ClaudeUsageIndicator';
import { CodexUsageIndicator } from '../components/CodexUsageIndicator';
import { GeminiUsageIndicator } from '../components/GeminiUsageIndicator';
import { VibeUsageIndicator } from '../components/VibeUsageIndicator';
import { OpenCodeUsageIndicator } from '../components/OpenCodeUsageIndicator';
import { claudeUsageAtom } from '../store/atoms/claudeUsageAtoms';
import { codexUsageAtom } from '../store/atoms/codexUsageAtoms';
import { geminiUsageAtom } from '../store/atoms/geminiUsageAtoms';
import { vibeUsageAtom } from '../store/listeners/vibeUsageListeners';
import { openCodeUsageAtom } from '../store/atoms/openCodeUsageAtoms';
import { useBrowserRefresh } from './useBrowserRefresh';
import { BrowserAntigravitySignIn } from './BrowserAntigravitySignIn';
import { BrowserOpenCodeSignIn } from './BrowserOpenCodeSignIn';
import { prunePanelGutterBadges, setPanelGutterBadge } from '../extensions/panels/panelGutterBadges';

type Request = (path: string, init?: RequestInit) => Promise<Response>;

export function useBrowserRailStatus(request: Request) {
  const store = useStore();
  const lastApplied = useRef(0);
  const sequence = useRef(0);
  const previousBadges = useRef<BrowserHostRailStatus['badges']>({});

  useEffect(() => () => {
    previousBadges.current = {};
    lastApplied.current = ++sequence.current;
    prunePanelGutterBadges(new Set());
  }, [request]);

  const load = useCallback(async (signal?: AbortSignal, refresh?: BrowserUsageProvider) => {
    const generation = ++sequence.current;
    const path = refresh ? `/rail-status?refresh=${refresh}` : '/rail-status';
    const response = await request(path, { signal });
    const snapshot: BrowserHostRailStatus = await response.json();
    return { generation, snapshot };
  }, [request]);

  const apply = useCallback(({ generation, snapshot }: Awaited<ReturnType<typeof load>>) => {
    if (generation <= lastApplied.current) return;
    lastApplied.current = generation;
    store.set(claudeUsageAtom, snapshot.claude);
    store.set(codexUsageAtom, snapshot.codex);
    store.set(geminiUsageAtom, snapshot.gemini);
    store.set(vibeUsageAtom, snapshot.vibe);
    store.set(openCodeUsageAtom, snapshot.opencode ?? null);
    const badges = snapshot.badges;
    for (const panelId of Object.keys(previousBadges.current)) {
      if (!Object.hasOwn(badges, panelId)) setPanelGutterBadge(panelId, null);
    }
    for (const [panelId, badge] of Object.entries(badges)) {
      const previous = previousBadges.current[panelId];
      if (badge.count !== previous?.count || badge.tone !== previous.tone) {
        setPanelGutterBadge(panelId, badge.count, badge.tone);
      }
    }
    previousBadges.current = badges;
  }, [store]);

  useBrowserRefresh(load, apply, 5_000);
  const refresh = useCallback(async (provider: BrowserUsageProvider) => {
    try { apply(await load(undefined, provider)); } catch { /* Keep the last reading. */ }
  }, [load, apply]);
  return refresh;
}

// Leave room for the provider label below each ring.
const toolbarPosition = { placement: 'bottom', offsetPx: 18 } as const;

export default function DesktopUsage({ request }: { request: Request }) {
  const refresh = useBrowserRailStatus(request);
  return <UsagePopoverPosition.Provider value={toolbarPosition}>
    <BrowserUsageIndicators request={request} refresh={refresh} />
  </UsagePopoverPosition.Provider>;
}

export function BrowserUsageIndicators({ request, refresh }: {
  request: Request;
  refresh: (provider: BrowserUsageProvider) => Promise<void>;
}) {
  const [signedIn, setSignedIn] = useState(false);
  const [openCodeSignedIn, setOpenCodeSignedIn] = useState(false);
  const postLogin = (path: string, body: object) => request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return <div className="browser-host-usage" aria-label="Provider usage">
    <div className="browser-host-provider"><ClaudeUsageIndicator onRefresh={() => refresh('claude')} /><span>Claude</span></div>
    <div className="browser-host-provider"><CodexUsageIndicator onRefresh={() => refresh('codex')} /><span>Codex</span></div>
    <div className="browser-host-provider"><GeminiUsageIndicator onRefresh={() => refresh('gemini')} accountAction={
      <BrowserAntigravitySignIn inSession={false} signedIn={signedIn}
        start={async () => (await postLogin('/antigravity-login', {})).json() as Promise<BrowserAntigravityChallenge>}
        finish={async (id, code) => {
          await postLogin('/antigravity-login/complete', { id, code });
          setSignedIn(true);
          await refresh('gemini');
        }} />
    } /><span>Gemini</span></div>
    <div className="browser-host-provider"><VibeUsageIndicator onRefresh={() => refresh('vibe')} /><span>Vibe</span></div>
    <div className="browser-host-provider"><OpenCodeUsageIndicator onRefresh={() => refresh('opencode')} accountAction={
      <BrowserOpenCodeSignIn
        signedIn={openCodeSignedIn}
        startOAuth={async () => (await postLogin('/opencode-login', {})).json() as Promise<BrowserOpenCodeChallenge>}
        pollOAuth={async (id) => {
          const response = await request(`/opencode-login/status?id=${encodeURIComponent(id)}`);
          const status = await response.json() as BrowserOpenCodeLoginStatus;
          if (status.status === 'completed') {
            setOpenCodeSignedIn(true);
            await refresh('opencode');
          }
          return status;
        }}
        loginApiKey={async (apiKey) => {
          await postLogin('/opencode-login/apikey', { apiKey });
          setOpenCodeSignedIn(true);
          await refresh('opencode');
        }}
      />
    } /><span>OpenCode</span></div>
  </div>;
}
