import { readFile } from 'node:fs/promises';
import { get } from 'node:http';
import { isIP, type Socket } from 'node:net';
import type { TrustedPhone } from '../../shared/phoneAccess';

interface Peer {
  ID: string;
  UserID: number;
  OS: string;
  HostName: string;
  Online: boolean;
  Expired?: boolean;
  Tags?: string[];
}
interface Identity {
  Node: { StableID: string; User: number; Addresses: string[]; Tags?: string[] };
  UserProfile: { ID: number; LoginName: string };
}

export function validPhone(phone: TrustedPhone) {
  return typeof phone?.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(phone.id) &&
    Number.isSafeInteger(phone.owner) && phone.owner > 0 && typeof phone.name === 'string' && !!phone.name;
}

export function ownPhones(status: { Self?: { UserID?: number }; Peer?: Record<string, Peer> }) {
  return Object.values(status.Peer ?? {}).filter(peer => peer.OS === 'android' && peer.Online &&
    !peer.Tags?.length && !peer.Expired && peer.UserID === status.Self?.UserID)
    .map(peer => ({ id: peer.ID, owner: peer.UserID, name: peer.HostName })).filter(validPhone);
}

// Serve terminates TLS and replaces X-Forwarded-For. Check the proxy side of the
// live loopback socket so another local user cannot just forge its headers.
export function rootConnection(table: string, remote: number, local: number) {
  const endpoint = (port: number) => '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  return table.split('\n').some(line => {
    const fields = line.trim().split(/\s+/);
    return fields[1] === endpoint(remote) && fields[2] === endpoint(local) && fields[3] === '01' && fields[7] === '0';
  });
}

const connections = new WeakMap<Socket, Promise<boolean>>();
function fromSystemProxy(socket: Socket) {
  const { remoteAddress, remotePort, localPort } = socket;
  if (process.platform !== 'linux' || remoteAddress !== '127.0.0.1' || !remotePort || !localPort) return false;
  const previous = connections.get(socket);
  if (previous) return previous;
  const check = readFile('/proc/net/tcp', 'utf8').then(table =>
    !socket.destroyed && rootConnection(table, remotePort, localPort)).catch(() => false);
  connections.set(socket, check);
  return check;
}

function whoIs(ip: string): Promise<Identity> {
  return new Promise((resolve, reject) => {
    const req = get({
      socketPath: '/var/run/tailscale/tailscaled.sock',
      headers: { Host: 'local-tailscaled.sock' },
      path: '/localapi/v0/whois?addr=' + encodeURIComponent(ip),
      timeout: 2000,
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('error', reject);
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 128 * 1024) response.destroy(Error('Unexpected Tailscale reply'));
      });
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(Error('Unknown Tailscale device'));
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    req.on('timeout', () => req.destroy(Error('Tailscale did not respond')));
    req.on('error', reject);
  });
}

// Serve can reuse a socket across clients. Always verify the device for this request.
export async function matchPhone(phone: TrustedPhone, origin: string, headers: Headers, lookup = whoIs) {
  const ip = headers.get('x-forwarded-for') ?? '';
  const family = isIP(ip);
  if (!family || ip.includes('%') || headers.has('tailscale-funnel-request') ||
      headers.get('x-forwarded-proto') !== 'https' || 'https://' + headers.get('x-forwarded-host') !== origin ||
      !headers.get('tailscale-user-login')) return false;
  try {
    const { Node, UserProfile } = await lookup(ip);
    return Node.StableID === phone.id && Node.User === phone.owner && UserProfile.ID === phone.owner &&
      !Node.Tags?.length && Node.Addresses.includes(ip + (family === 4 ? '/32' : '/128')) &&
      UserProfile.LoginName === headers.get('tailscale-user-login');
  } catch { return false; }
}

export async function verifyPhone(socket: Socket, phone: TrustedPhone, origin: string, headers: Headers) {
  return await fromSystemProxy(socket) && matchPhone(phone, origin, headers);
}
