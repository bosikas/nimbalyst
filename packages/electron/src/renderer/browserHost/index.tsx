import React, { lazy, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BrowserHostInfo } from '../../shared/browserHost';
import type { PanelRequest } from './BrowserPanel';
import { usePhoneWidth } from './BrowserPhone';
import { PhoneWorkspace, workspaceRequest } from './PhoneWorkspace';
import './browserHost.css';

const DesktopWorkspace = lazy(() => import('./BrowserDesktop'));

function App() {
  const phone = usePhoneWidth();
  const loopbackToken = document.querySelector<HTMLMetaElement>('meta[name="browser-host-loopback-token"]')?.content;
  const [device, setDevice] = useState(() => !!document.querySelector('meta[name="browser-host-trusted-phone"]'));
  const automatic = loopbackToken ?? (device ? 'phone-device' : undefined);
  const [token, setToken] = useState('');
  const [connected, setConnected] = useState<{ info: BrowserHostInfo; send: PanelRequest }>();
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(Boolean(automatic));

  const connect = React.useCallback(async (accessToken: string, signal?: AbortSignal) => {
    setConnecting(true);
    setError('');
    try {
      const send = workspaceRequest(accessToken, !!window.matchMedia?.('(width < 600px)').matches, signal);
      const info = await (await send('', { signal })).json() as BrowserHostInfo;
      if (!signal?.aborted) setConnected({ info, send });
    } catch (err) {
      if (!signal?.aborted) {
        setDevice(false);
        setError(err instanceof Error ? err.message : 'Cannot connect to Linux host');
      }
    } finally {
      if (!signal?.aborted) setConnecting(false);
    }
  }, []);

  useEffect(() => {
    if (!automatic) return;
    const controller = new AbortController();
    void connect(automatic, controller.signal);
    return () => controller.abort();
  }, [connect, automatic]);

  if (connected) {
    const Workspace = phone ? PhoneWorkspace : DesktopWorkspace;
    return <Suspense fallback={<p role="status">Loading workspace…</p>}>
      <Workspace info={connected.info} token={automatic ?? token} send={connected.send} disconnect={() => {
        setConnected(undefined);
        setToken('');
      }} />
    </Suspense>;
  }

  return (
    <main className="browser-host-sign-in">
      <h1>Connect to Nimbalyst</h1>
      {automatic && connecting ? <p role="status">Connecting…</p> : (
        <form onSubmit={(event) => {
          event.preventDefault();
          void connect(automatic ?? token);
        }}>
          {!automatic && <>
            <label htmlFor="browser-host-token">Host access token</label>
            <input id="browser-host-token" type="password" autoComplete="off" value={token} required
              onChange={(event) => setToken(event.target.value.trim())} />
          </>}
          <button type="submit" disabled={connecting}>Connect</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
