import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { scrubProviderApiKeys } from '@nimbalyst/runtime/ai/server/providerApiKeyScrub';

const startTimeout = 10_000;
const loginTimeout = 5 * 60_000;
const finishTimeout = 30_000;

function launchLogin(executable: string): ChildProcessWithoutNullStreams {
  const env = scrubProviderApiKeys({ ...process.env });
  delete env.AGY_ADC_AUTH;
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  delete env.GOOGLE_CLOUD_ACCESS_TOKEN;
  delete env.GOOGLE_OAUTH_ACCESS_TOKEN;
  delete env.GOOGLE_GEMINI_BASE_URL;
  return spawn(executable, ['acp', '--login'], {
    cwd: homedir(), env, windowsHide: true, stdio: 'pipe',
  });
}

interface LoginAttempt {
  id: string;
  /** Desktop window id or browser session id that started the attempt. */
  owner: number | string;
  child: ChildProcessWithoutNullStreams;
  completion: Promise<boolean>;
  submitted: boolean;
}

export class AntigravityLogin {
  private active?: LoginAttempt;
  /** When the last sign-in succeeded, so earlier auth failures can be treated as resolved. */
  signedInAt = 0;

  constructor(private readonly launch = launchLogin) {}

  async start(owner: number | string, executable: string): Promise<{ id: string; url: string }> {
    if (this.active?.submitted) throw new Error('Google sign-in is already completing. Try again shortly.');
    this.active?.child.kill();
    const child = this.launch(executable);
    const completion = new Promise<boolean>((resolve) => {
      child.once('error', () => resolve(false));
      child.once('close', (code) => resolve(code === 0));
    });
    const attempt: LoginAttempt = { id: randomUUID(), owner, child, completion, submitted: false };
    this.active = attempt;
    const startup = setTimeout(() => child.kill(), startTimeout);
    const expiry = setTimeout(() => child.kill(), loginTimeout);
    startup.unref();
    expiry.unref();
    child.stdin.on('error', () => child.kill());

    const url = await new Promise<string | null>((resolve) => {
      for (const stream of [child.stdout, child.stderr]) {
        let output = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
          output = (output + chunk).slice(-16_384);
          const match = /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s]+(?=\s)/.exec(output);
          if (match) resolve(match[0]);
        });
      }
      void completion.then(() => {
        clearTimeout(expiry);
        if (this.active === attempt) this.active = undefined;
        resolve(null);
      });
    });
    clearTimeout(startup);
    if (!url || this.active !== attempt) throw new Error('Could not start Google sign-in. Try again.');
    return { id: attempt.id, url };
  }

  async finish(owner: number | string, id: string, code: string): Promise<void> {
    if (typeof code !== 'string' || !code.trim() || code.length > 4096 || /[\r\n]/.test(code)) {
      throw new Error('Enter the Google authorization code or callback URL.');
    }
    const attempt = this.active;
    if (!attempt || attempt.owner !== owner || attempt.id !== id || attempt.submitted) {
      throw new Error('This Google sign-in attempt is no longer active. Start again.');
    }
    attempt.submitted = true;
    const timeout = setTimeout(() => attempt.child.kill(), finishTimeout);
    timeout.unref();
    attempt.child.stdin.end(code.trim() + '\n');
    const signedIn = await attempt.completion;
    clearTimeout(timeout);
    if (!signedIn) throw new Error('Google sign-in failed. Start again and use the new authorization code.');
    this.signedInAt = Date.now();
  }
}

/** One sign-in at a time, shared by the desktop usage popover and the browser host. */
export const antigravityLogin = new AntigravityLogin();
