import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import webPush, { type PushSubscription } from 'web-push';

export interface Attention {
  desk: number;
  sessions: string[];
}

// Android Chrome subscriptions only. Never let a client choose a server for the host to contact.
export function phoneSubscription(value: unknown): value is PushSubscription {
  const sub = value as PushSubscription | null;
  return !!sub && typeof sub.endpoint === 'string' &&
    /^https:\/\/fcm\.googleapis\.com\/(?:fcm\/send|wp)\/[A-Za-z0-9_:-]{1,2048}$/.test(sub.endpoint) &&
    typeof sub.keys?.auth === 'string' && /^[\w-]{22}$/.test(sub.keys.auth) &&
    typeof sub.keys.p256dh === 'string' && /^[\w-]{87}$/.test(sub.keys.p256dh);
}

interface PushState {
  binding: string;
  keys: { publicKey: string; privateKey: string };
  devices: PushSubscription[];
}

export async function createPhonePush(file: string, origin: string, workspace: string, token: string,
  read: () => Promise<Attention>, send = webPush.sendNotification) {
  const binding = createHash('sha256').update(JSON.stringify([origin, workspace, token])).digest('hex');
  const saved = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return '';
  });
  const parsed: PushState | undefined = saved ? JSON.parse(saved) : undefined;
  const state: PushState = parsed?.binding === binding ? parsed : {
    binding, keys: webPush.generateVAPIDKeys(), devices: [],
  };
  if (!Array.isArray(state.devices) || !state.devices.every(phoneSubscription)) throw Error('Invalid push subscriptions');
  let writes = Promise.resolve();
  function update(change: (devices: PushSubscription[]) => PushSubscription[]) {
    const next = writes.then(async () => {
      const devices = change(state.devices);
      const tmp = file + '.' + randomUUID();
      await writeFile(tmp, JSON.stringify({ ...state, devices }), { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
      state.devices = devices;
    });
    writes = next.catch(() => {});
    return next;
  }
  if (state !== parsed) await update(() => []);
  const options = { vapidDetails: { ...state.keys, subject: origin }, TTL: 300, timeout: 10000 };
  const previous = new Map<string, Attention>();
  let closed = false;
  let polling = false;
  async function poll() {
    if (closed || polling || !state.devices.length) return;
    polling = true;
    try {
      const now = await read();
      if (closed) return;
      await Promise.all(state.devices.map(async sub => {
        const last = previous.get(sub.endpoint);
        if (now.desk > (last?.desk ?? 0) || now.sessions.some(id => !last?.sessions.includes(id))) {
          try {
            await send(sub, 'attention', options);
          } catch (error) {
            const status = (error as { statusCode?: number }).statusCode;
            if (status === 404 || status === 410) {
              await update(devices => devices.filter(d => d !== sub));
              previous.delete(sub.endpoint);
            } else {
              console.warn('Browser phone notification delivery failed', status);
            }
            return;
          }
        }
        previous.set(sub.endpoint, now);
      }));
    } finally { polling = false; }
  }
  const timer = setInterval(() => { void poll().catch(() => console.warn('Browser phone attention check failed')); }, 30_000);
  timer.unref();
  return {
    publicKey: state.keys.publicKey,
    poll,
    async subscribe(sub: PushSubscription, enabled: boolean, confirm = false) {
      if (!phoneSubscription(sub)) throw Error('Invalid phone subscription');
      const device = { endpoint: sub.endpoint, keys: { auth: sub.keys.auth, p256dh: sub.keys.p256dh } };
      if (enabled && confirm) {
        try { await send(device, 'subscribed', options); }
        catch { throw Error('Phone notification confirmation failed'); }
      }
      if (enabled && state.devices.some(d => d.endpoint === device.endpoint &&
        d.keys.auth === device.keys.auth && d.keys.p256dh === device.keys.p256dh)) return;
      await update(devices => {
        const other = devices.filter(d => d.endpoint !== sub.endpoint);
        if (!enabled) return other;
        if (other.length >= 10) throw Error('Device limit reached');
        return [...other, device];
      });
      if (!enabled) previous.delete(sub.endpoint);
    },
    close() { closed = true; clearInterval(timer); },
  };
}

export type PhonePush = Awaited<ReturnType<typeof createPhonePush>>;
