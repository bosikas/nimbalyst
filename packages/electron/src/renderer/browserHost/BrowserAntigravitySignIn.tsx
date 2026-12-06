import { useId, useState, type FormEvent } from 'react';
import type { BrowserAntigravityChallenge } from '../../shared/browserHost';

export function BrowserAntigravitySignIn({ signedIn, start, finish, inSession = true }: {
  signedIn: boolean;
  inSession?: boolean;
  start: () => Promise<BrowserAntigravityChallenge>;
  finish: (id: string, code: string) => Promise<void>;
}) {
  const codeId = useId();
  const [challenge, setChallenge] = useState<BrowserAntigravityChallenge>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function begin() {
    setBusy(true);
    setError('');
    try {
      setChallenge(await start());
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not start Google sign-in');
    } finally {
      setBusy(false);
    }
  }

  async function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge || busy) return;
    const form = event.currentTarget;
    const code = String(new FormData(form).get('code') ?? '').trim();
    if (!code) return;
    form.reset();
    setBusy(true);
    setError('');
    try {
      await finish(challenge.id, code);
      setChallenge(undefined);
    } catch (error) {
      setChallenge(undefined);
      setError(error instanceof Error ? error.message : 'Google sign-in failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="browser-antigravity-sign-in">
      {signedIn ? <p role="status">Signed in to Google.{inSession && ' You can resend your prompt.'}</p> : <>
        {inSession && <p role="status">Gemini needs you to sign in to Google again.</p>}
        {challenge ? <form onSubmit={complete} className="flex flex-wrap items-end gap-2">
          <a className="select-text" href={challenge.url} target="_blank" rel="noopener noreferrer">Open Google sign-in</a>
          <label htmlFor={codeId} className="flex flex-col gap-1">
            Google authorization code or callback URL
            <input id={codeId} name="code" type="password" autoComplete="off" maxLength={4096} required disabled={busy} />
          </label>
          <button type="submit" disabled={busy}>Complete sign-in</button>
        </form> : <button type="button" disabled={busy} onClick={() => void begin()}>Sign in to Google</button>}
        {error && <p role="alert">{error}</p>}
      </>}
    </div>
  );
}
