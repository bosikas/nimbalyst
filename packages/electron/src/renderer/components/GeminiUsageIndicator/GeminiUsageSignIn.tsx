import { useId, useState, type FormEvent } from 'react';

export function GeminiUsageSignIn() {
  const codeId = useId();
  const [challenge, setChallenge] = useState<{ id: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const buttonClass = 'rounded bg-nim-tertiary px-2 py-1 text-[13px] text-nim hover:bg-nim-primary disabled:opacity-50';

  async function openSignIn(url?: string) {
    setBusy(true);
    setError('');
    try {
      if (!url) {
        const started = await window.electronAPI.invoke('gemini-usage:sign-in');
        setChallenge(started);
        url = started.url;
      }
      if (url) await window.electronAPI.openInBrowser(url);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Could not open Google sign-in.');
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
      await window.electronAPI.invoke('gemini-usage:complete-sign-in', challenge.id, code);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Google sign-in failed.');
    } finally {
      setChallenge(undefined);
      setBusy(false);
    }
  }

  return (
    <div className="gemini-usage-sign-in space-y-2 text-[13px] text-nim-muted">
      {challenge ? (
        <form className="space-y-2" onSubmit={complete}>
          <label className="block" htmlFor={codeId}>Paste the Google authorization code or callback URL.</label>
          <input
            id={codeId}
            name="code"
            className="w-full rounded border border-nim bg-nim-secondary px-2 py-1 text-nim"
            type="password"
            autoComplete="off"
            maxLength={4096}
            required
            disabled={busy}
          />
          <button type="submit" className={buttonClass} disabled={busy}>Complete sign-in</button>
          <button type="button" className="block underline" disabled={busy} onClick={() => void openSignIn(challenge.url)}>
            Reopen Google sign-in
          </button>
        </form>
      ) : (
        <>
          <p>Sign in to view your Gemini usage.</p>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void openSignIn()}>
            Sign in with Google
          </button>
        </>
      )}
      {error && <p role="alert" className="text-nim-error">{error}</p>}
    </div>
  );
}
