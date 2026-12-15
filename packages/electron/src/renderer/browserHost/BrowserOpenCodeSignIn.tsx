import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  BrowserOpenCodeChallenge,
  BrowserOpenCodeLoginStatus,
} from '../../shared/browserHost';

export function BrowserOpenCodeSignIn({
  signedIn,
  startOAuth,
  pollOAuth,
  loginApiKey,
}: {
  signedIn: boolean;
  startOAuth: () => Promise<BrowserOpenCodeChallenge>;
  pollOAuth: (id: string) => Promise<BrowserOpenCodeLoginStatus>;
  loginApiKey: (apiKey: string) => Promise<void>;
}) {
  const keyId = useId();
  const [mode, setMode] = useState<'oauth' | 'apikey'>('oauth');
  const [challenge, setChallenge] = useState<BrowserOpenCodeChallenge | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!challenge) return;
    let active = true;
    timerRef.current = window.setInterval(async () => {
      try {
        const status = await pollOAuth(challenge.id);
        if (!active) return;
        if (status.status === 'completed') {
          setChallenge(null);
          setError('');
        } else if (status.status !== 'pending') {
          setChallenge(null);
          setError(status.error || 'OpenCode sign-in did not complete.');
        }
      } catch (err) {
        if (!active) return;
        setChallenge(null);
        setError(err instanceof Error ? err.message : 'OpenCode sign-in failed.');
      }
    }, 2000);
    return () => {
      active = false;
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [challenge, pollOAuth]);

  async function beginOAuth() {
    setBusy(true);
    setError('');
    try {
      setChallenge(await startOAuth());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start OpenCode sign-in.');
    } finally {
      setBusy(false);
    }
  }

  async function submitApiKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get('apiKey') ?? '').trim();
    if (!apiKey) return;
    setBusy(true);
    setError('');
    try {
      await loginApiKey(apiKey);
      form.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OpenCode API key rejected.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="browser-opencode-sign-in space-y-2 text-[12px] text-nim-muted">
      {signedIn ? (
        <p role="status">Signed in to OpenCode Go.</p>
      ) : challenge ? (
        <div className="space-y-1.5">
          <a
            className="select-text underline text-nim"
            href={challenge.verificationUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Open OpenCode sign-in
          </a>
          <p className="select-text">
            Code: <code className="font-mono font-semibold text-nim">{challenge.userCode}</code>
          </p>
          <p className="text-[11px] text-nim-faint">Waiting for approval…</p>
        </div>
      ) : mode === 'oauth' ? (
        <div className="space-y-1.5">
          <p>Sign in with your OpenCode account to view Go limits.</p>
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" disabled={busy} onClick={() => void beginOAuth()}>
              {busy ? 'Starting…' : 'Sign in with OpenCode'}
            </button>
            <button type="button" onClick={() => { setMode('apikey'); setError(''); }}>
              Use API key
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submitApiKey} className="space-y-1.5">
          <label htmlFor={keyId} className="block">OpenCode Go API key</label>
          <input id={keyId} name="apiKey" type="password" autoComplete="off" maxLength={4096} required disabled={busy} />
          <div className="flex items-center gap-2">
            <button type="submit" disabled={busy}>Save key</button>
            <button type="button" onClick={() => { setMode('oauth'); setError(''); }}>Use OpenCode account</button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
