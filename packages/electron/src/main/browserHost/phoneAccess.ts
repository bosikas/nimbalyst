import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PhoneAction, PhoneStatus, TrustedPhone } from '../../shared/phoneAccess';
import { ownPhones } from './phoneIdentity';

export interface ManagedPhone {
  port: number;
  workspace: string;
  origin?: string;
  trustedPhone?: TrustedPhone;
  change(origin?: string, trustedPhone?: TrustedPhone): Promise<void>;
  token(): string;
}

interface Network {
  phones?: TrustedPhone[];
  state: PhoneStatus['state'];
  origin?: string;
}
interface Routes {
  AllowFunnel?: Record<string, boolean>;
  TCP?: Record<string, { HTTPS?: boolean }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
}
interface Operations {
  read(): Promise<Network>;
  login(): Promise<void>;
  serve(enable: boolean, port: number): Promise<void>;
  reveal(token: string): Promise<void>;
}

export function parseTailscale(status: { BackendState?: string; Self?: { DNSName?: string } },
  routes: Routes, port: number): Network {
  if (status.BackendState !== 'Running') return { state: 'signedOut' };
  const name = status.Self?.DNSName?.replace(/\.$/, '');
  if (!name || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(name) ||
      Object.values(routes.AllowFunnel ?? {}).some(Boolean)) return { state: 'blocked' };
  const origin = 'https://' + name;
  const web = Object.entries(routes.Web ?? {}).filter(([key]) => key.endsWith(':443'));
  const tls = routes.TCP?.['443'];
  if (!web.length && !tls) return { state: 'off', origin };
  const handlers = routes.Web?.[name + ':443']?.Handlers;
  if (tls?.HTTPS && web.length === 1 && handlers && Object.keys(handlers).length === 1 &&
      handlers['/']?.Proxy?.replace(/\/$/, '') === 'http://127.0.0.1:' + port) return { state: 'on', origin };
  return { state: 'blocked' };
}

// The renderer never supplies command arguments, addresses, ports or credentials.
export function createPhoneAccess(host: ManagedPhone, operations: Operations) {
  let busy = false;
  return async (action: PhoneAction): Promise<PhoneStatus> => {
    if (busy) throw Error('A phone access change is already in progress.');
    busy = true;
    try {
      if (action === 'login') await operations.login();
      if (action === 'disable' && host.origin) {
        const previous = host.origin;
        // Revoke the origin and token even if the machine has lost its tailnet connection.
        await host.change(undefined);
        const routes = await operations.read();
        if (routes.state === 'on' && routes.origin === previous) await operations.serve(false, host.port);
      }
      let network = await operations.read();
      if (action === 'enable') {
        if (!network.origin || (host.origin && host.origin !== network.origin)) {
          throw Error('Check the private Tailscale address before enabling phone access.');
        }
        const origin = network.origin;
        if (!host.origin) await host.change(origin);
        try {
          if (network.state === 'off') await operations.serve(true, host.port);
          network = await operations.read();
          if (network.state !== 'on' || network.origin !== origin) throw Error('Private HTTPS is unavailable.');
        } catch (error) {
          await host.change(undefined);
          throw error;
        }
      }
      const active = network.state === 'on' && host.origin === network.origin;
      if (action === 'forget' && host.trustedPhone) await host.change(host.origin);
      if (action && typeof action === 'object') {
        const selected = network.phones?.find(phone => phone.id === action.trust);
        if (!selected || !active || host.trustedPhone) throw Error('Refresh the list and choose a connected phone.');
        await host.change(host.origin, selected);
      }
      if (action === 'token') {
        if (!active) throw Error('Enable phone access before viewing the token.');
        await operations.reveal(host.token());
      }
      return {
        workspace: host.workspace, configured: !!host.origin,
        state: active ? 'on' : host.origin && network.origin && host.origin !== network.origin ? 'blocked'
          : network.state === 'on' ? 'off' : network.state,
        trustedPhone: host.trustedPhone,
        ...(active && { origin: network.origin, phones: network.phones }),
      };
    } finally { busy = false; }
  };
}

export function trustedLogin(output: string) {
  return output.match(/(?:^|\s)(https:\/\/login\.tailscale\.com\/(?:a|admin)\/[A-Za-z0-9_?=\-./&%]+)(?=\s|$)/)?.[1];
}

const exec = promisify(execFile);
const cli = '/usr/bin/tailscale';
export function tailscaleOperations(port: number, open: (url: string) => Promise<void>, reveal: Operations['reveal']): Operations {
  async function run(args: string[]) {
    // Let the OS handle elevation. A configured Tailscale operator needs no password prompt.
    async function launch(elevated: boolean) {
      const job = exec(elevated ? '/usr/bin/pkexec' : cli, elevated ? [cli, ...args] : args,
        { timeout: 180_000, maxBuffer: 128 * 1024 });
      let output = '';
      let opened = false;
      function receive(data: Buffer) {
        output += data.toString();
        const url = trustedLogin(output);
        if (!opened && url) {
          opened = true;
          void open(url).catch(() => job.child.kill());
        }
      }
      job.child.stdout?.on('data', receive);
      job.child.stderr?.on('data', receive);
      await job;
    }
    try {
      try { await launch(false); }
      catch (error) {
        if (!/access denied|permission denied|sudo tailscale/i.test((error as { stderr?: string }).stderr ?? '')) throw error;
        await launch(true);
      }
    } catch {
      throw Error('Tailscale did not finish. Check the system prompt and HTTPS permissions, then try again.');
    }
  }
  return {
    async read() {
      try {
        const status = JSON.parse((await exec(cli, ['status', '--json'], { timeout: 5000 })).stdout);
        const routes = status.BackendState === 'Running'
          ? JSON.parse((await exec(cli, ['serve', 'status', '--json'], { timeout: 5000 })).stdout) : {};
        return { ...parseTailscale(status, routes, port), phones: ownPhones(status) };
      } catch { return { state: 'unavailable' }; }
    },
    login: () => run(['up', '--timeout=3m']),
    serve: enabled => run(['serve', '--bg', '--https=443', enabled ? 'http://127.0.0.1:' + port : 'off']),
    reveal,
  };
}
