/**
 * Detects whether a headless CLI agent is not just installed but *usable*, and
 * caches the answer for the enablement gate.
 *
 * Grok Build, Cursor Agent and Antigravity CLI can default to on
 * based on what's available on the machine.
 * The naive way to do that is to detect at first boot and write
 * `enabled: true` into settings. That is a trap — the user turns the provider
 * off, the next launch detects it again, and the app overrides them. The bug
 * only ever appears on launch two.
 *
 * So nothing is persisted. This module answers "is it available right now?",
 * `resolveProviderEnabled()` uses that only as the fallback for a setting the
 * user has never touched, and an explicit `enabled: false` still wins through
 * the `??`. There is no first-boot decision to get stuck on.
 *
 * "Usable" means installed AND logged in. CLIs are commonly present but
 * signed out, and enabling on mere presence puts an agent in the model picker
 * that fails on the user's first turn.
 *
 * Antigravity CLI is verified through a noninteractive ACP handshake.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scrubProviderApiKeys } from '@nimbalyst/runtime/ai/server/providerApiKeyScrub';
import { ANTIGRAVITY_EXECUTABLE, ANTIGRAVITY_INSTALL_PATHS } from '@nimbalyst/runtime/ai/server/protocols/AntigravityACPProtocol';

type ProbeSpecAgentId = 'grok-build' | 'cursor-agent';
export type HeadlessAgentId = ProbeSpecAgentId | 'antigravity-acp';

/**
 * A CLI on the user's PATH whose sign-in state can be asked for directly.
 */
interface CliProbeSpec {
  executableName: string;
  homeRelativeInstallPaths: readonly string[];
  /** Argv for a cheap command that fails, or says so, when signed out. */
  authArgs: readonly string[];
  /**
   * Decide sign-in from the auth command's output.
   *
   * Neither CLI uses its exit code to report this: `grok models` exits 0 while
   * printing "You are not authenticated", and `cursor-agent status` exits 0
   * either way. So the text is the only signal, and it is matched
   * negatively — anything that looks like a sign-out message is a no, and
   * everything else is a yes. A vendor rewording their success string must not
   * silently disable the provider.
   */
  looksSignedOut: RegExp;
}

const PROBE_SPECS: Readonly<Record<ProbeSpecAgentId, CliProbeSpec>> = Object.freeze({
  'grok-build': {
    executableName: 'grok',
    homeRelativeInstallPaths: ['.grok/bin/grok', '.local/bin/grok'],
    authArgs: ['models'],
    looksSignedOut: /not authenticated|not logged in|please (?:sign|log) in/i,
  },
  'cursor-agent': {
    executableName: 'cursor-agent',
    homeRelativeInstallPaths: ['.local/bin/cursor-agent'],
    authArgs: ['status'],
    looksSignedOut: /not logged in|unauthorized|please (?:sign|log) in/i,
  },
});

export interface HeadlessAgentAvailability {
  installed: boolean;
  signedIn: boolean;
  /** Resolved executable, when found. */
  executablePath?: string;
}

/**
 * Pure decision, separated from the environment that produces it.
 *
 * The facts (does the binary exist, what did the auth command print) come from
 * a subprocess that a unit test cannot reproduce; the rule for turning those
 * facts into "available" is testable on its own.
 */
export function decideAvailability(
  agent: ProbeSpecAgentId,
  facts: { executablePath?: string; authOutput?: string; authFailed?: boolean },
): HeadlessAgentAvailability {
  if (!facts.executablePath) {
    return { installed: false, signedIn: false };
  }
  const spec = PROBE_SPECS[agent];
  if (facts.authFailed) {
    // The CLI is there but would not run. Treat as unusable rather than
    // guessing; a provider that errors on first use is worse than one absent.
    return { installed: true, signedIn: false, executablePath: facts.executablePath };
  }
  const signedOut = spec.looksSignedOut.test(facts.authOutput ?? '');
  return {
    installed: true,
    signedIn: !signedOut,
    executablePath: facts.executablePath,
  };
}

function findExecutable(spec: Pick<CliProbeSpec, 'executableName' | 'homeRelativeInstallPaths'>, pathValue: string | undefined): string | undefined {
  const home = os.homedir();
  const candidates: string[] = [];
  for (const relative of spec.homeRelativeInstallPaths) {
    candidates.push(path.join(home, ...relative.split('/')));
  }
  for (const entry of (pathValue ?? '').split(path.delimiter)) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
    if (trimmed) candidates.push(path.join(trimmed, spec.executableName));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Unreadable path: keep looking.
    }
  }
  return undefined;
}

function runAuthProbe(
  executablePath: string,
  spec: CliProbeSpec,
  env: NodeJS.ProcessEnv,
): Promise<{ authOutput?: string; authFailed?: boolean }> {
  return new Promise((resolve) => {
    // An explicit callback rather than promisify: a `promisify.custom` on a
    // mocked child_process would bypass the spy at the test boundary.
    execFile(
      executablePath,
      [...spec.authArgs],
      { timeout: 10_000, env, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
        // A non-zero exit that still printed a recognizable sign-out message is
        // a sign-out, not a broken CLI.
        if (error && !combined.trim()) {
          resolve({ authFailed: true });
          return;
        }
        resolve({ authOutput: combined });
      },
    );
  });
}

const UNAVAILABLE: HeadlessAgentAvailability = Object.freeze({ installed: false, signedIn: false });

let cache: Partial<Record<HeadlessAgentId, HeadlessAgentAvailability>> = {};
let inFlight: Promise<void> | null = null;
let antigravityProbe: Promise<void> | undefined;
let antigravityProbedAt = 0;
let enhancedPathLoader: (() => string) | null = null;

/**
 * Injected from main-process startup rather than imported.
 *
 * A GUI-launched app has only `/usr/bin:/bin:/usr/sbin:/sbin` on PATH, which
 * misses every location either vendor installs to — so without the enhanced
 * PATH the probe reports "not installed" for a CLI that works fine in the
 * user's terminal. Injection (not a static `CLIManager` import) keeps this
 * module free of a cycle through the service layer.
 */
export function setHeadlessAgentEnhancedPathLoader(loader: (() => string) | null): void {
  enhancedPathLoader = loader;
}

/**
 * Cached answer for the synchronous enablement gate.
 *
 * Returns "unavailable" until the async probe has finished, so a provider
 * appears after the asynchronous startup probes. `resolveProviderEnabled`
 * is synchronous and only reads the cached answer.
 */
export function getCachedHeadlessAgentAvailability(agent: HeadlessAgentId): HeadlessAgentAvailability {
  return cache[agent] ?? UNAVAILABLE;
}

export function isHeadlessAgentAvailable(agent: string): boolean {
  if (agent !== 'antigravity-acp' && !Object.hasOwn(PROBE_SPECS, agent)) return false;
  const availability = getCachedHeadlessAgentAvailability(agent as HeadlessAgentId);
  return availability.installed && availability.signedIn;
}

/** Probe independently so the default model does not wait on other CLIs. */
export function ensureAntigravityAvailability(enhancedPath = safeLoadEnhancedPath(), force = false): Promise<void> {
  if (antigravityProbe) return antigravityProbe;
  if (!force && Date.now() - antigravityProbedAt < 30_000) return Promise.resolve();
  antigravityProbe = (async () => {
    const executablePath = findExecutable({
      executableName: ANTIGRAVITY_EXECUTABLE,
      homeRelativeInstallPaths: ANTIGRAVITY_INSTALL_PATHS,
    }, enhancedPath ?? process.env.PATH);
    if (!executablePath) {
      cache['antigravity-acp'] = UNAVAILABLE;
      return;
    }
    const { AntigravityACPProvider } = await import('@nimbalyst/runtime/ai/server/providers/AntigravityACPProvider');
    const signedIn = await AntigravityACPProvider.probeSubscription(executablePath, enhancedPath);
    cache['antigravity-acp'] = { installed: true, signedIn, executablePath };
  })().catch(() => {
    cache['antigravity-acp'] = UNAVAILABLE;
  }).finally(() => {
    antigravityProbedAt = Date.now();
    antigravityProbe = undefined;
  });
  return antigravityProbe;
}

/**
 * Probe the agents and populate the cache. Safe to call repeatedly; concurrent
 * calls share one run.
 */
export function refreshHeadlessAgentAvailability(
  enhancedPathOverride?: string,
): Promise<void> {
  if (inFlight) return inFlight;

  const enhancedPath = enhancedPathOverride ?? safeLoadEnhancedPath();
  const antigravity = ensureAntigravityAvailability(enhancedPath);

  inFlight = (async () => {
    const env = scrubProviderApiKeys({ ...process.env, ...(enhancedPath ? { PATH: enhancedPath } : {}) });
    const next: Partial<Record<HeadlessAgentId, HeadlessAgentAvailability>> = {};

    await Promise.all((Object.keys(PROBE_SPECS) as ProbeSpecAgentId[]).map(async (agent) => {
      const spec = PROBE_SPECS[agent];
      const executablePath = findExecutable(spec, enhancedPath || process.env.PATH);
      if (!executablePath) {
        next[agent] = decideAvailability(agent, {});
        return;
      }
      try {
        const probe = await runAuthProbe(executablePath, spec, env);
        next[agent] = decideAvailability(agent, { executablePath, ...probe });
      } catch {
        next[agent] = decideAvailability(agent, { executablePath, authFailed: true });
      }
    }));

    cache = { ...cache, ...next };
    await antigravity;
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}

function safeLoadEnhancedPath(): string | undefined {
  try {
    return enhancedPathLoader?.() || undefined;
  } catch {
    return undefined;
  }
}

export function __resetHeadlessAgentAvailabilityForTests(
  seed?: Partial<Record<HeadlessAgentId, HeadlessAgentAvailability>>,
): void {
  cache = seed ?? {};
  inFlight = null;
  antigravityProbe = undefined;
  antigravityProbedAt = 0;
  enhancedPathLoader = null;
}
