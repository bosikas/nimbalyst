import React, { useEffect, useState } from 'react';

type Request = (path: string, init?: RequestInit) => Promise<Response>;

async function manager() {
  await navigator.serviceWorker.register('/phone-worker.js');
  return (await navigator.serviceWorker.ready).pushManager;
}

async function connect(request: Request, push: PushManager, confirm: boolean) {
  let subscription = await push.getSubscription();
  if (!subscription && !confirm) return false;
  const { publicKey } = await (await request('/phone-push')).json() as { publicKey: string };
  const key = subscription?.options.applicationServerKey;
  if (subscription && key && btoa(String.fromCharCode(...new Uint8Array(key)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') !== publicKey) {
    // The host rotated its signing keys. A subscription cannot change keys in place.
    if (!confirm) return false;
    await subscription.unsubscribe();
    subscription = null;
  }
  const device = subscription ?? await push.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  try {
    await save(request, device, true, confirm);
  } catch (reason) {
    if (!subscription) await device.unsubscribe();
    throw reason;
  }
  return true;
}

async function save(request: Request, subscription: PushSubscription, enabled: boolean, confirm = false) {
  await request('/phone-push', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription, enabled, confirm }),
  });
}

export function PhoneAlerts({ request }: { request: Request }) {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const supported = 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator;
  useEffect(() => {
    if (!supported) return;
    let active = true;
    void manager().then(push => active && Notification.permission === 'granted' ? connect(request, push, false) : false)
      .then(connected => { if (active) setEnabled(connected); })
      .catch(() => { if (active) setError('Could not restore notifications. Tap Alerts to retry.'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [supported, request]);
  if (!supported) return null;
  async function toggle() {
    setBusy(true);
    setError('');
    try {
      if (!enabled && await Notification.requestPermission() !== 'granted') throw Error('Allow notifications for this site in Chrome.');
      const push = await manager();
      if (enabled) {
        const subscription = await push.getSubscription();
        if (subscription) {
          await save(request, subscription, false);
          await subscription.unsubscribe();
        }
        setEnabled(false);
      } else {
        setEnabled(await connect(request, push, true));
      }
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
      </svg>Alerts
    </button>
    {error && <p role="alert">{error}</p>}
  </div>;
}
