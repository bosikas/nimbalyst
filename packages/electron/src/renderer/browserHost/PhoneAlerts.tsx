import React, { useEffect, useState } from 'react';

export function PhoneAlerts({ request }: { request: (path: string, init?: RequestInit) => Promise<Response> }) {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const supported = 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator;
  useEffect(() => {
    if (!supported) return;
    let active = true;
    void navigator.serviceWorker.ready.then(reg => reg.pushManager.getSubscription())
      .then(subscription => { if (active) setEnabled(!!subscription); })
      .catch(() => { if (active) setError('Could not read notification settings'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [supported]);
  if (!supported) return null;
  async function toggle() {
    setBusy(true);
    setError('');
    try {
      if (!enabled && await Notification.requestPermission() !== 'granted') throw Error('Allow notifications in Chrome first');
      const manager = (await navigator.serviceWorker.ready).pushManager;
      const previous = await manager.getSubscription();
      const subscription = previous ?? (!enabled ? await manager.subscribe({
        userVisibleOnly: true, applicationServerKey: (await (await request('/phone-push')).json()).publicKey,
      }) : null);
      if (subscription) {
        try {
          await request('/phone-push', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ subscription, enabled: !enabled }),
          });
        } catch (reason) {
          if (!previous) await subscription.unsubscribe();
          throw reason;
        }
        if (enabled) await subscription.unsubscribe();
      }
      setEnabled(!enabled);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not change notifications');
    } finally { setBusy(false); }
  }
  return <div className="phone-alerts">
    <button type="button" disabled={busy} aria-label="Attention notifications" aria-pressed={enabled}
      title={enabled ? 'Turn off notifications' : 'Turn on notifications'} onClick={() => void toggle()}>
      <svg className="browser-phone-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 9a6 6 0 0 1 12 0c0 5 2 6 2 8H4c0-2 2-3 2-8M10 20a2.5 2.5 0 0 0 4 0"/>
        <path d={enabled ? 'M2 9a10 10 0 0 1 2-6m16 0a10 10 0 0 1 2 6' : 'm3 3 18 18'}/>
      </svg>
    </button>
    {error && <p role="alert">{error}</p>}
  </div>;
}
