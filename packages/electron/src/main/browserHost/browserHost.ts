import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { isHumanTurnBoundary } from '@nimbalyst/runtime/ai/server/interactivePromptTools';
import type { SessionData } from '@nimbalyst/runtime/ai/server/types';
import {
  browserPromptImageLimit, type BrowserPromptImage,
  pendingBrowserPermissions, type BrowserHostApproval, type BrowserHostAutomation,
  type BrowserHostExtension, type BrowserHostInfo, type BrowserHostSession,
  type BrowserTranscriptPage, type BrowserHostSessionHistory, type BrowserHostSessionSummary,
  type BrowserHostPromptReceipt, type BrowserHostRailStatus, type BrowserUsageProvider,
  type BrowserWorkspaceEvents, type BrowserAntigravityChallenge,
  BrowserOpenCodeChallenge,
  BrowserOpenCodeLoginStatus,
} from '../../shared/browserHost';
import { trackBrowserWorkspaceEvents } from './browserWorkspaceEvents';
import { createPhonePush, phoneSubscription, type PhonePush } from './browserPush';
import type { ManagedPhone } from './phoneAccess';
import type { TrustedPhone } from '../../shared/phoneAccess';
import { validPhone, verifyPhone } from './phoneIdentity';

type BrowserHostAccess = { token: string; auth?: never } | { auth: 'loopback'; token?: never };

export type BrowserHostConfig = BrowserHostAccess & {
  phoneOrigin?: string;
  managePhone?: boolean;
  trustedPhone?: TrustedPhone;
  workspacePath: string;
  rendererPath: string;
  pdfPath?: string;
  fileLinkPaths?: string[];
};

export interface BrowserHostServices {
  readBadges?: () => BrowserHostRailStatus['badges'];
  phonePush?: PhonePush;
  readRailStatus?: (refresh?: BrowserUsageProvider) => Promise<BrowserHostRailStatus>;
  getWorkspaceFolders?: () => string[];
  readWorkspaceEvents?: () => BrowserWorkspaceEvents;
  getAppearance?: () => Promise<BrowserHostInfo['appearance']>;
  listSessions: () => Promise<BrowserHostSessionSummary[]>;
  listSessionHistory?: (includeArchived: boolean) => Promise<BrowserHostSessionHistory>;
  invokeSessionHistory?: (channel: string, args: unknown[]) => Promise<unknown>;
  hasSession: (id: string) => Promise<boolean>;
  getSession: (id: string) => Promise<(BrowserHostSession & Pick<SessionData, 'metadata'>) | null>;
  antigravityLogin?: {
    start: (sessionId?: string) => Promise<BrowserAntigravityChallenge>;
    finish: (sessionId: string | undefined, challengeId: string, code: string) => Promise<void>;
  };
  openCodeLogin?: {
    startOAuth: () => Promise<BrowserOpenCodeChallenge>;
    pollOAuth: (id: string) => Promise<BrowserOpenCodeLoginStatus>;
    loginApiKey: (apiKey: string) => Promise<{ success: boolean; message?: string; error?: string }>;
  };
  interruptSession: (id: string) => Promise<{ success: boolean }>;
  sendQueuedPromptNow: (id: string, promptId: string) => Promise<{ success: boolean; error?: string }>;
  queuePrompt: (id: string, prompt: string, images?: BrowserPromptImage[]) => Promise<BrowserHostPromptReceipt>;
  saveDraft?: (id: string, draft: string) => Promise<boolean>;
  respondToPermission: (id: string, requestId: string, decision: BrowserHostApproval) => Promise<{ success: boolean }>;
  listExtensions: () => Promise<BrowserHostExtension[]>;
  readPanelAssets?: (extensionId: string, phone?: boolean) => Promise<{ source: string; css: string } | null>;
  callPanelTool?: (extensionId: string, toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  invokePanel?: (extensionId: string, channel: string, args: unknown[]) => Promise<unknown>;
  listAutomations: () => Promise<string>;
  createAutomation: (automation: BrowserHostAutomation) => Promise<string>;
}

const maxFileBytes = 32 * 1024 * 1024;
const maxBodyBytes = 64 * 1024;
const scheduleTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const weekdays = new Set(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const loopbackHost = /^127\.0\.0\.1(?::\d{1,5})?$/;
const assetPath = /^\/assets\/[\w][\w./-]*$/;
const fingerprinted = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|mjs|css|woff2?)$/;
const publicFiles = new Set(['/prism.js', '/manifest.webmanifest', '/phone-192.png', '/phone-512.png', '/phone-worker.js']);
const contentTypes: Record<string, string> = {
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: securityHeaders });
}

function acceptsEncoding(value: string | null, encoding: string) {
  return value?.split(',').some(item => {
    const [name, quality] = item.trim().toLowerCase().split(/\s*;\s*q=/);
    return name === encoding && (quality === undefined || Number(quality) > 0);
  });
}

function snapshot(request: Request, body: string, panelCode = false) {
  // The same snapshot may travel as plain JSON or gzip.
  const etag = 'W/"' + createHash('sha256').update(body).digest('base64url') + '"';
  const headers = { ...securityHeaders, ETag: etag,
    ...(panelCode && { 'Cache-Control': 'private, no-cache', Vary: 'Authorization' }) };
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  return new Response(body, { headers: { ...headers, 'Content-Type': 'application/json' } });
}

function promptPageStart(messages: BrowserHostSession['messages'], before: number) {
  let prompts = 0;
  for (let i = before - 1; i >= 0; i--) {
    if (isHumanTurnBoundary(messages[i]) && ++prompts === 5) return i;
  }
  return 0;
}

// Keep only fingerprints, never message bodies. A missing baseline costs one
// full window, and clients without a window continue to get the legacy snapshot.
function transcriptResponses() {
  const baselines = new Map<string, Map<string, number>>();
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
  return (request: Request, query: URLSearchParams, { messages, ...session }: BrowserHostSession) => {
    const cursor = query.get('window');
    const anchor = cursor === 'latest' ? -1 : messages.findIndex(row => String(row.id) === cursor);
    // Live updates keep the oldest loaded turn in view.
    const start = anchor < 0 ? promptPageStart(messages, messages.length)
      : query.get('older') === '1' ? promptPageStart(messages, anchor) : anchor;
    const rows = messages.slice(start);
    const hashes = rows.map(digest);
    const hasOlder = start > 0;
    const etag = 'W/"' + digest([session, hasOlder, hashes]) + '"';
    const headers = { ...securityHeaders, ETag: etag, 'Content-Type': 'application/json' };
    const previous = request.headers.get('if-none-match');
    const known = previous && baselines.get(previous);
    baselines.delete(etag);
    baselines.set(etag, new Map(hashes.map((hash, index) => [hash, index])));
    if (baselines.size > 32) baselines.delete(baselines.keys().next().value!);
    if (previous === etag) return new Response(null, { status: 304, headers });

    const changed: typeof messages = [];
    const order = hashes.map((hash, index) => {
      const cached = known ? known.get(hash) : undefined;
      if (cached !== undefined) return cached;
      changed.push(rows[index]);
      return null;
    });
    return new Response(JSON.stringify({
      ...session, messages: changed, order, hasOlder,
    } satisfies BrowserTranscriptPage), { headers });
  };
}

function failure(error: string, status: number): Response {
  return json({ error }, status);
}

async function readBody(request: Request, byteLimit = maxBodyBytes): Promise<Record<string, unknown> | null> {
  if (!request.body || request.headers.get('content-type') !== 'application/json') return null;
  const reader = request.body.getReader();
  try {
    let length = 0;
    const chunks: Uint8Array[] = [];
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      length += read.value.length;
      if (length > byteLimit) return null;
      chunks.push(read.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function parseAutomation(input: Record<string, unknown> | null): BrowserHostAutomation | null {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
  if (!input || !title || title.length > 120 || !prompt || prompt.length > 32_000) return null;
  if (input.type === 'interval' && typeof input.minutes === 'number' &&
      Number.isInteger(input.minutes) && input.minutes >= 1 && input.minutes <= 10_080) {
    return { title, prompt, schedule: { type: 'interval', minutes: input.minutes } };
  }
  if (typeof input.time !== 'string' || !scheduleTime.test(input.time)) return null;
  if (input.type === 'daily') return { title, prompt, schedule: { type: 'daily', time: input.time } };
  if (input.type === 'weekly' && Array.isArray(input.days) && input.days.length > 0 &&
      input.days.length <= 7 && input.days.every((day) => typeof day === 'string' && weekdays.has(day))) {
    return { title, prompt, schedule: { type: 'weekly', time: input.time, days: [...new Set<string>(input.days)] } };
  }
  return null;
}

function isInside(root: string, filePath: string): boolean {
  const path = relative(root, filePath);
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

async function readPdf(config: BrowserHostConfig): Promise<Response> {
  if (!config.pdfPath) return failure('PDF unavailable', 404);
  const filePath = await realpath(resolve(config.workspacePath, config.pdfPath)).catch(() => null);
  if (!filePath || !isInside(config.workspacePath, filePath)) return failure('PDF unavailable', 404);

  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) return failure('PDF unavailable', 404);
    if (info.size > maxFileBytes) return failure('PDF exceeds 32 MB', 413);
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) return failure('PDF changed while reading', 409);
    return new Response(new Uint8Array(data.subarray(0, bytesRead)), {
      headers: { ...securityHeaders, 'Content-Type': 'application/pdf' },
    });
  } finally {
    await file.close();
  }
}

async function readLinkedFile(path: string | null, allowedPaths: string[]): Promise<Response> {
  const unavailable = () => failure('This file has not been shared with this browser workspace', 404);
  if (!path || !isAbsolute(path) || !allowedPaths.length) return unavailable();
  const filePath = await realpath(path).catch(() => null);
  if (!filePath || !allowedPaths.some((allowed) => filePath === allowed || isInside(allowed, filePath))) {
    return unavailable();
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return unavailable();
  try {
    const info = await file.stat();
    const currentPath = await realpath(filePath).catch(() => null);
    const currentInfo = currentPath === filePath ? await stat(currentPath).catch(() => null) : null;
    if (!info.isFile() || currentInfo?.dev !== info.dev || currentInfo?.ino !== info.ino) return unavailable();
    if (info.size > maxFileBytes) return failure('File exceeds 32 MB', 413);
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) return failure('File changed while reading', 409);
    return new Response(new Uint8Array(data.subarray(0, bytesRead)), {
      headers: {
        ...securityHeaders,
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment',
        'Cache-Control': 'no-store',
      },
    });
  } finally {
    await file.close();
  }
}

export function createBrowserHostHandler(config: BrowserHostConfig, services: BrowserHostServices) {
  const transcript = transcriptResponses();
  const loopbackToken = config.auth === 'loopback' ? randomBytes(32).toString('hex') : undefined;
  const authorization = Buffer.from('Bearer ' + (loopbackToken ?? config.token));

  return async (request: Request, verify?: (device: TrustedPhone) => Promise<boolean>): Promise<Response> => {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    const phone = !!config.token && url.origin === config.phoneOrigin;
    const forwarded = ['forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'tailscale-user-login']
      .some(name => request.headers.has(name));
    if ((!phone && (!loopbackHost.test(url.host) || forwarded)) || (origin && origin !== url.origin)) {
      return failure('Origin denied', 403);
    }

    const pathname = url.pathname;
    const device = phone && config.managePhone && config.trustedPhone;
    const deviceAccess = () => device && verify ? verify(device) : false;
    if (request.method === 'GET' && (pathname === '/' || publicFiles.has(pathname) || assetPath.test(pathname))) {
      const file = pathname === '/' ? 'browser-host.html' : pathname.slice(1);
      const filePath = resolve(config.rendererPath, file);
      const type = pathname === '/' ? 'text/html; charset=utf-8' : contentTypes[extname(file)];
      if (!type || !isInside(config.rendererPath, filePath)) return failure('Not found', 404);

      const compressed = fingerprinted.test(pathname) && acceptsEncoding(request.headers.get('accept-encoding'), 'br')
        ? await readFile(filePath + '.br').catch(() => null) : null;
      const data = compressed ?? await readFile(filePath).catch(() => null);
      if (!data) return failure('Browser build asset unavailable', 404);
      if (pathname === '/') {
        const nonce = randomBytes(18).toString('base64');
        const policy = securityHeaders['Content-Security-Policy'].replace(
          "script-src 'self'", `script-src 'self' blob: 'nonce-${nonce}'`,
        );
        const accessMeta = loopbackToken ? `<meta name="browser-host-loopback-token" content="${loopbackToken}">`
          : await deviceAccess() ? '<meta name="browser-host-trusted-phone" content="true">' : '';
        return new Response(data.toString('utf8').replace('<head>', `<head><meta name="extension-import-map" content="${nonce}">${accessMeta}`), {
          headers: {
            ...securityHeaders, 'Content-Type': type, 'Content-Security-Policy': policy,
            'Cross-Origin-Resource-Policy': 'same-origin',
          },
        });
      }
      return new Response(new Uint8Array(data), {
        headers: {
          ...securityHeaders, 'Content-Type': type,
          ...(compressed && { 'Content-Encoding': 'br' }),
          ...(fingerprinted.test(pathname) && { 'Cache-Control': 'private, max-age=31536000, immutable' }),
        },
      });
    }

    const supplied = Buffer.from(request.headers.get('authorization') ?? '');
    // The phone marker is public. Device authorization comes only from the verified Serve request.
    const deviceRequest = request.headers.get('authorization') === 'Bearer phone-device';
    if (deviceRequest ? !await deviceAccess() :
        supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      return failure('Access token required', 401);
    }

    if (phone && services.phonePush && pathname === '/api/phone-push') {
      if (request.method === 'GET') return json({ publicKey: services.phonePush.publicKey });
      if (request.method === 'POST') {
        const body = await readBody(request, 4096);
        if (!phoneSubscription(body?.subscription) || typeof body?.enabled !== 'boolean') return failure('Invalid phone subscription', 400);
        try {
          await services.phonePush.subscribe(body.subscription, body.enabled, body.confirm === true);
        } catch {
          return failure('Could not update notifications. Try again or check Chrome site permissions.', 502);
        }
        return json({ success: true });
      }
    }
    if (request.method === 'GET' && pathname === '/api') {
      const info: BrowserHostInfo = {
        ...(phone && services.phonePush && { phonePush: true }),
        workspaceName: basename(config.workspacePath),
        workspacePath: config.workspacePath,
        appearance: await services.getAppearance?.(),
        pdfName: config.pdfPath ? basename(config.pdfPath) : null,
      };
      return json(info);
    }
    if (request.method === 'GET' && pathname === '/api/sessions') {
      const sessions = await services.listSessions();
      return json(sessions.map(({ id, title }) => ({ id, title })));
    }
    if (request.method === 'GET' && pathname === '/api/workspace-events' && services.readWorkspaceEvents) {
      return json(services.readWorkspaceEvents());
    }
    if (request.method === 'GET' && pathname === '/api/session-history' && services.listSessionHistory) {
      const view = url.searchParams.get('view');
      const includeArchived = view !== 'phone' && view !== 'active';
      const history = await services.listSessionHistory(includeArchived);
      const active = includeArchived ? history : history.filter(row => !row.isArchived);
      if (view !== 'phone') return snapshot(request, JSON.stringify(active));
      const waiting = active.filter(row => row.sessionType !== 'workstream' && row.hasPendingInteractivePrompt).length;
      if (url.searchParams.get('count') === '1') return json({ waiting });
      const days = url.searchParams.get('days');
      if (days === null) return snapshot(request, JSON.stringify(active)); // Older phone clients.
      if (days !== 'all' && (!Number.isSafeInteger(Number(days)) || Number(days) < 1)) return failure('Invalid history window', 400);
      const cutoff = days === 'all' ? -Infinity : Date.now() - Number(days) * 86400000;
      const chats = active.filter(row => row.sessionType !== 'workstream');
      const selected = url.searchParams.get('selected');
      const ids = new Set(chats.filter(row => row.updatedAt >= cutoff || row.isPinned || row.processing ||
        row.hasPendingInteractivePrompt || row.id === selected).map(row => row.id));
      const hasOlder = ids.size < chats.length;
      // Preserve the tree for grouping without showing older parents as recent chats.
      const byId = new Map(active.map(row => [row.id, row]));
      const included = new Set(ids);
      for (const id of included) {
        const parent = byId.get(id)?.parentSessionId;
        if (parent) included.add(parent);
      }
      const sessions = active.filter(row => included.has(row.id)).map(row =>
        ids.has(row.id) ? row : { ...row, contextOnly: true });
      return snapshot(request, JSON.stringify({ sessions, hasOlder, waiting }));
    }
    if (request.method === 'POST' && pathname === '/api/session-history/command' && services.invokeSessionHistory) {
      const input = await readBody(request);
      if (typeof input?.channel !== 'string' || !Array.isArray(input.args) || input.args.length > 4) {
        return failure('Invalid Sessions command', 400);
      }
      try {
        return json({ result: await services.invokeSessionHistory(input.channel, input.args) });
      } catch (error) {
        return failure(error instanceof Error ? error.message : 'Sessions command failed', 400);
      }
    }
    if (request.method === 'GET' && pathname === '/api/pdf') {
      return readPdf(config);
    }
    if (request.method === 'GET' && pathname === '/api/file-link') {
      return readLinkedFile(url.searchParams.get('path'), config.fileLinkPaths ?? []);
    }
    if (request.method === 'GET' && pathname === '/api/extensions') {
      return json(await services.listExtensions());
    }
    if (request.method === 'GET' && pathname === '/api/rail-status' && services.readRailStatus) {
      const refresh = url.searchParams.get('refresh');
      if (refresh !== null && refresh !== 'claude' && refresh !== 'codex' && refresh !== 'gemini' && refresh !== 'vibe' && refresh !== 'opencode') {
        return failure('Unknown usage provider', 400);
      }
      return json(await services.readRailStatus(refresh ?? undefined));
    }
    const extension = /^\/api\/extensions\/([\w.-]{1,160})\/(panel|tool|invoke)$/.exec(pathname);
    if (extension) {
      const [, id, action] = extension;
      if (action === 'panel' && request.method === 'GET') {
        const mobile = url.searchParams.get('view') === 'phone';
        const assets = await services.readPanelAssets?.(id, mobile);
        return assets ? snapshot(request, JSON.stringify(assets), mobile) : failure('Extension panel unavailable', 404);
      }
      if (action === 'invoke' && request.method === 'POST' && services.invokePanel) {
        const input = await readBody(request);
        if (typeof input?.channel !== 'string' || !/^[\w:-]{1,160}$/.test(input.channel) || !Array.isArray(input.args)) {
          return failure('Invalid extension command request', 400);
        }
        try {
          return json({ result: await services.invokePanel(id, input.channel, input.args) });
        } catch (error) {
          return failure(error instanceof Error ? error.message : 'Extension command failed', 400);
        }
      }
      if (action === 'tool' && request.method === 'POST' && services.callPanelTool) {
        const input = await readBody(request);
        if (typeof input?.toolName !== 'string' || !/^[\w.-]{1,160}$/.test(input.toolName) ||
            !input.args || typeof input.args !== 'object' || Array.isArray(input.args)) {
          return failure('Invalid extension tool request', 400);
        }
        try {
          return json({ result: await services.callPanelTool(id, input.toolName, input.args as Record<string, unknown>) });
        } catch (error) {
          return failure(error instanceof Error ? error.message : 'Extension tool failed', 400);
        }
      }
      return failure('Method denied', 405);
    }
    if (pathname === '/api/automations') {
      if (request.method !== 'GET' && request.method !== 'POST') return failure('Method denied', 405);
      const automation = request.method === 'POST' ? parseAutomation(await readBody(request)) : null;
      if (request.method === 'POST' && !automation) return failure('Invalid automation', 400);
      try {
        const text = automation
          ? await services.createAutomation(automation)
          : await services.listAutomations();
        return json({ text }, automation ? 201 : 200);
      } catch {
        return failure('Open this workspace on the host and enable the Automations extension', 503);
      }
    }

    const openCodeLoginMatch = /^\/api\/opencode-login(?:\/(status|apikey))?$/.exec(pathname);
    if (openCodeLoginMatch) {
      const [, action] = openCodeLoginMatch;
      const login = services.openCodeLogin;
      if (!login) return failure('OpenCode sign-in is unavailable here', 404);
      if (action === 'status') {
        if (request.method !== 'GET') return failure('Method denied', 405);
        const id = url.searchParams.get('id');
        if (!id || id.length > 128) return failure('Missing OpenCode sign-in id', 400);
        try {
          return json(await login.pollOAuth(id));
        } catch (error) {
          return failure(error instanceof Error ? error.message : 'OpenCode sign-in check failed', 409);
        }
      }
      if (request.method !== 'POST') return failure('Method denied', 405);
      try {
        if (action === 'apikey') {
          const { apiKey } = await readBody(request, 8_192) ?? {};
          if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 4_096 || /[\r\n\0]/.test(apiKey)) {
            return failure('Enter a valid OpenCode Go API key', 400);
          }
          const result = await login.loginApiKey(apiKey.trim());
          return result.success ? json(result) : failure(result.error ?? 'OpenCode API key rejected', 409);
        }
        return json(await login.startOAuth());
      } catch (error) {
        return failure(error instanceof Error ? error.message : 'OpenCode sign-in failed', 409);
      }
    }

    const loginMatch = /^\/api\/(?:sessions\/([\w-]{1,128})\/)?antigravity-login(\/complete)?$/.exec(pathname);
    if (loginMatch) {
      if (request.method !== 'POST') return failure('Method denied', 405);
      const [, sessionId, complete] = loginMatch;
      const login = services.antigravityLogin;
      if (!login || (sessionId && (await services.getSession(sessionId))?.provider !== 'antigravity-acp')) {
        return failure('Google sign-in is unavailable here', 404);
      }
      try {
        if (!complete) return json(await login.start(sessionId));
        const { id: challengeId, code } = await readBody(request, 8_192) ?? {};
        if (typeof challengeId !== 'string' || challengeId.length > 128 ||
            typeof code !== 'string' || !code.trim() || code.length > 4_096 || /[\r\n\0]/.test(code)) {
          return failure('Enter the authorization code or callback URL from Google', 400);
        }
        await login.finish(sessionId, challengeId, code.trim());
        return json({ success: true });
      } catch (error) {
        return failure(error instanceof Error ? error.message : 'Google sign-in failed', 409);
      }
    }
    const match = /^\/api\/sessions\/([\w-]{1,128})(?:\/(interrupt|prompt|permission|draft|send-now))?$/.exec(pathname);
    if (!match) return failure('Not found', 404);
    const [, id, action] = match;
    if (request.method !== (action ? 'POST' : 'GET')) return failure('Method denied', 405);
    if (action && action !== 'permission' && !await services.hasSession(id)) {
      return failure('Session unavailable', 404);
    }
    if (action === 'interrupt') {
      const result = await services.interruptSession(id);
      return result.success ? json({ success: true }) : failure('Session could not be interrupted', 409);
    }
    if (action === 'send-now') {
      const { promptId } = await readBody(request) ?? {};
      if (typeof promptId !== 'string' || !promptId.trim() || promptId.length > 128) {
        return failure('Invalid queued prompt', 400);
      }
      const result = await services.sendQueuedPromptNow(id, promptId);
      return result.success ? json({ success: true }, 202) : failure(result.error ?? 'Queued prompt could not be sent', 409);
    }
    if (action === 'prompt') {
      const input = await readBody(request, maxBodyBytes + Math.ceil(browserPromptImageLimit / 3) * 4);
      const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
      if (!prompt || prompt.length > 32_000) return failure('Invalid prompt', 400);
      const images: BrowserPromptImage[] = [];
      if (input?.images !== undefined) {
        if (!Array.isArray(input.images) || input.images.length > 10) return failure('Invalid images', 400);
        let totalBytes = 0;
        for (const image of input.images) {
          const { filename, mimeType, base64 } = image ?? {};
          if (typeof filename !== 'string' || !filename.trim() || filename.length > 255 ||
              typeof mimeType !== 'string' || !/^image\/(png|jpeg|jpg|gif|webp|heic|heif)$/.test(mimeType) ||
              typeof base64 !== 'string' || !base64.length || base64.length % 4 !== 0 ||
              /[^A-Za-z0-9+/]/.test(base64.replace(/={1,2}$/, ''))) {
            return failure('Invalid image attachment', 400);
          }
          totalBytes += Buffer.byteLength(base64, 'base64');
          if (totalBytes > browserPromptImageLimit) return failure('Images must total 20 MB or less', 400);
          images.push({ filename, mimeType, base64 });
        }
      }
      try {
        const { id: promptId, createdAt } = images.length
          ? await services.queuePrompt(id, prompt, images)
          : await services.queuePrompt(id, prompt);
        return json({ success: true, receipt: { id: promptId, createdAt } }, 202);
      } catch {
        return failure('Could not queue prompt', 409);
      }
    }
    if (action === 'draft' && services.saveDraft) {
      const input = await readBody(request);
      if (typeof input?.draft !== 'string' || input.draft.length > 32_000) return failure('Invalid draft', 400);
      return await services.saveDraft(id, input.draft) ? json({ success: true }) : failure('Draft could not be saved', 409);
    }
    if (action === 'draft') return failure('Session drafts are unavailable', 404);
    const session = await services.getSession(id);
    if (!session) return failure('Session unavailable', 404);
    if (!action && url.searchParams.get('permissions') === '1') return json(pendingBrowserPermissions(session.messages));
    if (action === 'permission') {
      const input = await readBody(request);
      const requestId = input?.requestId;
      const decision = input?.decision;
      if (typeof requestId !== 'string' || (decision !== 'allow' && decision !== 'deny')) {
        return failure('Invalid permission response', 400);
      }
      if (!pendingBrowserPermissions(session.messages).some((prompt) => prompt.requestId === requestId)) {
        return failure('Permission request is no longer pending', 409);
      }
      const result = await services.respondToPermission(id, requestId, decision);
      return result.success ? json({ success: true }) : failure('Permission response could not be delivered', 409);
    }

    const {
      title, provider, messages, createdAt, updatedAt, model, mode, isArchived,
      parentSessionId, worktreeId, worktreePath, tokenUsage, draftInput, processing, queuedPrompts, executingPromptIds, metadata,
      antigravityAuthRequired,
    } = session;
    const data = {
      id, title, provider, messages, createdAt, updatedAt, model, mode, isArchived,
      parentSessionId, worktreeId, worktreePath, draftInput, processing, queuedPrompts, executingPromptIds, antigravityAuthRequired,
      tokenUsage: tokenUsage ?? (metadata?.tokenUsage as BrowserHostSession['tokenUsage']),
      metadata: metadata && {
        effortLevel: metadata.effortLevel,
        thinkingMode: metadata.thinkingMode,
        sessionStatus: metadata.sessionStatus,
        currentTodos: metadata.currentTodos,
      },
    } satisfies BrowserHostSession;
    return url.searchParams.has('window') ? transcript(request, url.searchParams, data) : snapshot(request, JSON.stringify(data));
  };
}

export async function startBrowserHosts(
  configPath: string,
  rendererPath: string,
  createServices: (workspacePath: string) => BrowserHostServices,
) {
  let text = await readFile(configPath, 'utf8');
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new Error('Browser host configuration is not valid JSON');
  }
  const entries = Array.isArray(input) ? input : [input];
  if (entries.length === 0) throw new Error('Browser host requires at least one workspace');
  const configs = await Promise.all(entries.map((entry: unknown) => resolveBrowserHostConfig(entry, rendererPath)));
  if (configs.filter(c => c.managePhone).length > 1) throw Error('Choose a single managed phone listener');
  const tokens = configs.flatMap(({ token }) => token === undefined ? [] : [token]);
  if (new Set(configs.map(({ port }) => port)).size !== configs.length ||
      new Set(tokens).size !== tokens.length) {
    throw new Error('Browser host requires distinct ports and access tokens');
  }
  await stat(join(rendererPath, 'browser-host.html'));

  const hosts: Array<Awaited<ReturnType<typeof listenBrowserHost>>> = [];
  try {
    for (const [index, { workspacePath, workspaceRoot, port, ...config }] of configs.entries()) {
      const services = createServices(workspacePath);
      const events = trackBrowserWorkspaceEvents(services.getWorkspaceFolders ?? (() => [workspacePath]));
      let phonePush: PhonePush | undefined;
      try {
        const push = (origin?: string, token?: string) => origin && token
          ? createPhonePush(configPath + '.' + port + '.push', origin, workspaceRoot, token, async () => ({
            desk: services.readBadges?.()['com.marius.awm.awm']?.count ?? 0,
            sessions: (await services.listSessionHistory?.(false) ?? [])
              .filter(s => !s.isArchived && s.sessionType !== 'workstream' && s.hasPendingInteractivePrompt).map(s => s.id),
          })) : undefined;
        phonePush = await push(config.phoneOrigin, config.token);
        const handler = () => createBrowserHostHandler({ ...config, workspacePath: workspaceRoot }, {
          ...services, phonePush, readWorkspaceEvents: events.read,
        });
        let handle = handler();
        const phone: ManagedPhone | undefined = config.managePhone && config.token ? {
          port, workspace: basename(workspaceRoot),
          get origin() { return config.phoneOrigin; },
          get trustedPhone() { return config.trustedPhone; },
          token: () => config.token!,
          async change(origin, trustedPhone) {
            const sameOrigin = !!origin && origin === config.phoneOrigin;
            const token = sameOrigin ? config.token : randomBytes(32).toString('hex');
            const next = entries.slice();
            next[index] = { ...entries[index], phoneOrigin: origin, token, trustedPhone };
            await resolveBrowserHostConfig(next[index], rendererPath);
            if (await readFile(configPath, 'utf8') !== text) throw Error('Browser host settings changed. Restart before retrying.');
            const nextText = JSON.stringify(Array.isArray(input) ? next : next[0], null, 2) + '\n';
            const nextPush = sameOrigin ? phonePush : await push(origin, token);
            try {
              const tmp = configPath + '.' + randomBytes(12).toString('hex');
              await writeFile(tmp, nextText, { mode: 0o600, flag: 'wx' });
              await rename(tmp, configPath);
            } catch (error) { if (!sameOrigin) nextPush?.close(); throw error; }
            text = nextText;
            entries[index] = next[index];
            Object.assign(config, { phoneOrigin: origin, token, trustedPhone });
            if (!sameOrigin) phonePush?.close();
            phonePush = nextPush;
            handle = handler();
          },
        } : undefined;
        hosts.push(await listenBrowserHost(port, (request, verify) => handle(request, verify),
          () => { phonePush?.close(); events.dispose(); }, () => config.phoneOrigin, phone));
      } catch (error) {
        phonePush?.close();
        events.dispose();
        throw error;
      }
    }
    return hosts;
  } catch (error) {
    for (const host of hosts) host.close();
    throw error;
  }
}

async function resolveBrowserHostConfig(input: unknown, rendererPath: string) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Each browser host configuration must be an object');
  }
  const config = input as Partial<Omit<BrowserHostConfig, 'rendererPath'>> & { port?: number };
  let access: BrowserHostAccess;
  if (config.auth === 'loopback' && config.token === undefined) {
    access = { auth: 'loopback' };
  } else if (config.auth === undefined && typeof config.token === 'string' && /^[a-f0-9]{64}$/.test(config.token)) {
    access = { token: config.token };
  } else {
    throw new Error('Browser host requires a random 32-byte hex token');
  }
  if (typeof config.workspacePath !== 'string' || !isAbsolute(config.workspacePath)) {
    throw new Error('Browser host requires an absolute workspace path');
  }
  if (config.pdfPath !== undefined && (
    typeof config.pdfPath !== 'string' || isAbsolute(config.pdfPath) || extname(config.pdfPath).toLowerCase() !== '.pdf'
  )) {
    throw new Error('Browser host requires a workspace-relative PDF path');
  }
  const port = config.port ?? 17864;
  const phoneOrigin = config.phoneOrigin;
  const managePhone = config.managePhone === true;
  const trustedPhone = config.trustedPhone;
  if (trustedPhone !== undefined && (!managePhone || !phoneOrigin || !validPhone(trustedPhone)))
    throw Error('Automatic sign-in requires a managed phone origin and a valid device');
  if (managePhone && !access.token) throw Error('Managed phone access requires a token');
  if (phoneOrigin !== undefined && (!access.token || typeof phoneOrigin !== 'string' ||
      !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(?::\d{1,5})?$/.test(phoneOrigin) ||
      new URL(phoneOrigin).origin !== phoneOrigin)) {
    throw new Error('Phone access requires token authentication and an exact private Tailscale HTTPS origin');
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Browser host port must be between 1024 and 65535');
  }
  const workspacePath = config.workspacePath;
  const workspaceRoot = await realpath(workspacePath);
  if (!(await stat(workspaceRoot)).isDirectory()) throw new Error('Browser host workspace must be a directory');
  const fileLinkPaths = config.fileLinkPaths === undefined ? [] : config.fileLinkPaths;
  if (!Array.isArray(fileLinkPaths) || !fileLinkPaths.every((path) => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Browser host fileLinkPaths must be an array of absolute paths');
  }
  const resolvedFileLinkPaths = await Promise.all(fileLinkPaths.map((path) => realpath(path).catch(() => resolve(path))));
  if (resolvedFileLinkPaths.some((path) => resolve(path, '..') === path)) {
    throw new Error('Browser host fileLinkPaths cannot share a filesystem root');
  }
  return { ...access, phoneOrigin, managePhone, trustedPhone, port, workspacePath, workspaceRoot, pdfPath: config.pdfPath, rendererPath, fileLinkPaths: resolvedFileLinkPaths };
}

async function listenBrowserHost(port: number, handle: ReturnType<typeof createBrowserHostHandler>, dispose: () => void,
  origin: () => string | undefined, managed?: ManagedPhone) {
  const server = createServer(async (request, response) => {
    const phoneOrigin = origin();
    const host = request.headers.host ?? '';
    let result: Response;
    try {
      const phone = phoneOrigin === 'https://' + host;
      if (!loopbackHost.test(host) && !phone) {
        result = failure('Host denied', 403);
      } else {
        const target = request.url ?? '/';
        if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
          result = failure('Invalid request path', 400);
        } else {
          const init: RequestInit & { duplex?: 'half' } = {
            method: request.method,
            headers: request.headers as HeadersInit,
          };
          if (request.method === 'POST' && request.headers['content-type'] === 'application/json') {
            init.body = Readable.toWeb(request) as ReadableStream<Uint8Array>;
            init.duplex = 'half';
          }
          const incoming = new Request((phone ? phoneOrigin : 'http://' + host) + target, init);
          result = await handle(incoming, phone && phoneOrigin
            ? device => verifyPhone(request.socket, device, phoneOrigin, incoming.headers) : undefined);
        }
      }
    } catch {
      result = failure('Linux host request failed', 500);
    }
    request.resume();
    const type = result.headers.get('content-type');
    const text = type === 'text/javascript' || type === 'text/css' || type === 'application/json';
    const headers = Object.fromEntries(result.headers);
    if (text || result.status === 304) headers.vary = [headers.vary, 'Accept-Encoding'].filter(Boolean).join(', ');
    const gzip = !headers['content-encoding'] && acceptsEncoding(request.headers['accept-encoding'] ?? null, 'gzip');
    const data = Buffer.from(await result.arrayBuffer());
    // A mobile tab can close while the workspace is still producing the response.
    if (response.destroyed || !response.socket || response.socket.destroyed) return;
    if (text && gzip && data.length >= 1024) {
      response.writeHead(result.status, { ...headers, 'Content-Encoding': 'gzip' });
      pipeline(Readable.from([data]), createGzip({ level: 4 }), response, error => {
        if (error) response.destroy(error);
      });
    } else {
      response.writeHead(result.status, headers);
      response.end(data);
    }
  });
  server.once('close', dispose);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return { port, phone: managed, close: () => server.close() };
}
