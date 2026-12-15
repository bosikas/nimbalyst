import React, { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  OpenCodeDeviceLoginChallenge,
  OpenCodeDeviceLoginStatus,
} from '../../../shared/openCodeUsage';

interface OpenCodeUsageSignInProps {
  onSignedIn?: () => Promise<void> | void;
}

export function OpenCodeUsageSignIn({ onSignedIn }: OpenCodeUsageSignInProps) {
  const keyInputId = useId();
  const [mode, setMode] = useState<'oauth' | 'apikey'>('apikey');
  const [challenge, setChallenge] = useState<OpenCodeDeviceLoginChallenge | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!challenge) return;
    let active = true;

    const poll = async () => {
      try {
        const result = await window.electronAPI.invoke(
          'opencode-auth:poll-oauth',
          challenge.id,
        ) as OpenCodeDeviceLoginStatus;
        if (!active) return;
        if (result.status === 'completed') {
          setChallenge(null);
          setError('');
          await onSignedIn?.();
        } else if (result.status !== 'pending') {
          setChallenge(null);
          setError(result.error || 'OpenCode sign-in did not complete.');
        }
      } catch (err) {
        if (!active) return;
        setChallenge(null);
        setError(err instanceof Error ? err.message : 'OpenCode sign-in failed.');
      }
    };

    pollTimerRef.current = window.setInterval(() => {
      void poll();
    }, 2000);

    return () => {
      active = false;
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [challenge, onSignedIn]);

  async function startOAuth() {
    setBusy(true);
    setError('');
    try {
      const started = await window.electronAPI.invoke(
        'opencode-auth:start-oauth',
        { openBrowser: true },
      ) as OpenCodeDeviceLoginChallenge;
      setChallenge(started);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start OpenCode sign-in.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelOAuth() {
    if (!challenge) return;
    const id = challenge.id;
    setChallenge(null);
    await window.electronAPI.invoke('opencode-auth:cancel-oauth', id).catch(() => undefined);
  }

  async function copyUserCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable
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
      const result = await window.electronAPI.invoke('opencode-auth:login-apikey', apiKey) as {
        success: boolean;
        error?: string;
      };
      if (!result.success) {
        setError(result.error || 'OpenCode API key rejected.');
      } else {
        form.reset();
        await onSignedIn?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save OpenCode API key.');
    } finally {
      setBusy(false);
    }
  }

  const buttonClass =
    'rounded bg-nim-tertiary px-2.5 py-1.5 text-[12px] font-medium text-nim hover:bg-nim-primary hover:text-white transition-colors disabled:opacity-50 cursor-pointer';

  return (
    <div className="opencode-usage-sign-in space-y-2.5 text-[12px] text-nim-muted">
      {challenge ? (
        <div className="space-y-2 rounded-md border border-nim bg-nim-tertiary/40 p-2.5">
          <p className="text-nim">Finish signing in in your browser.</p>
          <div className="flex items-center justify-between gap-2 rounded bg-nim-secondary px-2 py-1.5 font-mono text-[13px] font-semibold text-nim select-text">
            <span data-testid="opencode-device-code">{challenge.userCode}</span>
            <button
              type="button"
              onClick={() => void copyUserCode(challenge.userCode)}
              className="text-[11px] font-sans font-normal text-nim-muted hover:text-nim underline cursor-pointer"
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="text-[11px] text-nim-faint">Waiting for browser approval…</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="text-[11px] underline text-nim hover:opacity-80 cursor-pointer"
              onClick={() => void window.electronAPI.openExternal(challenge.verificationUrl)}
            >
              Reopen browser
            </button>
            <button
              type="button"
              className="text-[11px] underline text-nim-muted hover:text-nim cursor-pointer"
              onClick={() => void cancelOAuth()}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : mode === 'oauth' ? (
        <div className="space-y-2">
          <p>Sign in to track Go limits. OpenCode 1.x needs a Go API key to run models.</p>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              onClick={() => void startOAuth()}
              data-testid="opencode-usage-signin-oauth"
            >
              {busy ? 'Opening…' : 'Sign in with OpenCode'}
            </button>
            <button
              type="button"
              className="text-[11px] underline text-nim-muted hover:text-nim cursor-pointer"
              onClick={() => { setMode('apikey'); setError(''); }}
            >
              Use API key
            </button>
          </div>
        </div>
      ) : (
        <form className="space-y-2" onSubmit={submitApiKey}>
          <label className="block" htmlFor={keyInputId}>
            OpenCode Go API key
          </label>
          <input
            id={keyInputId}
            name="apiKey"
            type="password"
            autoComplete="off"
            maxLength={4096}
            placeholder="Paste key from opencode.ai/console"
            required
            disabled={busy}
            className="w-full rounded border border-nim bg-nim-secondary px-2 py-1 text-nim font-mono text-[12px]"
          />
          <div className="flex items-center gap-2">
            <button type="submit" className={buttonClass} disabled={busy}>
              {busy ? 'Checking…' : 'Save key'}
            </button>
            <button
              type="button"
              className="text-[11px] underline text-nim-muted hover:text-nim cursor-pointer"
              onClick={() => { setMode('oauth'); setError(''); }}
            >
              Use OpenCode account
            </button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="text-[12px] text-nim-error select-text">
          {error}
        </p>
      )}
    </div>
  );
}
