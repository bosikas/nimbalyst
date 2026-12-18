import React, { useEffect, useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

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
      <MaterialSymbol icon={enabled ? 'notifications_active' : 'notifications_off'} size={20}/>
    </button>
    {error && <p role="alert">{error}</p>}
  </div>;
}
