import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import type { PhoneAction, PhoneStatus } from '../../../../shared/phoneAccess';

const descriptions = {
  signedOut: 'Sign in to Tailscale on this computer and your Android phone using the same network.',
  off: 'Use Desk, Sessions and Backlog from Android Chrome over private Tailscale HTTPS.',
  on: 'Scan the address with your phone. In Chrome, choose Install app.',
  unavailable: 'Check that Tailscale is installed and running on this computer.',
  blocked: 'Check MagicDNS and your HTTPS routes. Phone access requires a private address and a dedicated HTTPS port.',
};

export function PhoneAccessPanel() {
  const [status, setStatus] = useState<PhoneStatus | null>(null);
  const [busy, setBusy] = useState<PhoneAction>();
  const [error, setError] = useState('');
  const [qr, setQr] = useState('');
  const origin = status?.origin;

  async function change(action: PhoneAction) {
    setError('');
    setBusy(action);
    try {
      setStatus(await window.electronAPI.invoke('browser-host:phone', action));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Check phone access and try again.');
    } finally { setBusy(undefined); }
  }
  useEffect(() => {
    if (typeof window.electronAPI?.invoke === 'function') void change('status');
  }, []);
  useEffect(() => {
    let current = true;
    setQr('');
    if (origin) void QRCode.toDataURL(origin, { width: 168, margin: 3 })
      .then(data => { if (current) setQr(data); }).catch(() => { /* Keep the selectable address. */ });
    return () => { current = false; };
  }, [origin]);

  if (!status && !error) return null;
  const state = status?.state;
  const control = (action: PhoneAction, title: string, primary = false) => (
    <button type="button" disabled={!!busy} onClick={() => void change(action)}
      className={'px-3 py-2 rounded-lg text-[13px] font-medium cursor-pointer disabled:opacity-60 ' +
        (primary ? 'border-none bg-nim-primary text-nim-on-primary' : 'bg-nim-secondary text-nim border border-nim')}>
      {busy === action ? action === 'login' ? 'Waiting for sign-in…' : 'Working…' : title}
    </button>
  );

  return (
    <section className="phone-access-panel provider-panel-section pb-4 mb-4 border-b border-nim select-text"
      aria-label="Android workspace" aria-busy={!!busy}>
      <div className="flex flex-wrap items-start gap-4">
        <div className="flex-1 min-w-0">
          <h4 className="provider-panel-section-title text-[15px] font-semibold text-nim m-0">Android workspace</h4>
          {status && <p className="mt-1 mb-2 text-[13px] text-nim-muted" role="status">
            {status.workspace} · {state === 'on' ? 'Connected to Tailscale' : status.configured ? 'Connection unavailable' : 'Access off'}
          </p>}
          {state && <p className="text-[13px] leading-relaxed text-nim-muted my-2">{descriptions[state]}</p>}
          {origin && <p className="break-all my-2 text-[13px] text-nim">{origin}</p>}
          {status?.trustedPhone ? <>
            <p className="text-[13px] text-nim my-2">Automatic sign-in on {status.trustedPhone.name}</p>
            {control('forget', 'Require token again')}
          </> : state === 'on' && <>
            <p className="text-[13px] text-nim-muted my-2">{status?.phones?.length
              ? 'Choose one phone for automatic sign-in. Other devices need the token.'
              : 'Connect your Android phone to Tailscale and refresh, or enter the token on the phone.'}</p>
            {status?.phones?.map(phone => <div key={phone.id} className="my-2">
              {control({ trust: phone.id }, 'Trust ' + phone.name)}
            </div>)}
          </>}
          {state === 'on' && <p className="text-[12px] text-nim-muted my-2">Turning off access revokes the token on every phone.</p>}
        </div>
        {origin && qr && <img className="rounded-lg" width={136} height={136} src={qr} alt="Scan to open the private phone address"/>}
      </div>
      <div className="flex flex-wrap items-center gap-2 mt-2">
        {state === 'signedOut' && control('login', 'Sign in to Tailscale', true)}
        {state === 'off' && control('enable', 'Turn on phone access', true)}
        {state === 'on' && control('token', 'Show token', !status?.trustedPhone)}
        {status?.configured && control('disable', 'Turn off access')}
        {control('status', 'Refresh')}
      </div>
      {error && <p role="alert" className="text-[13px] text-nim-error mt-2">{error}</p>}
    </section>
  );
}
