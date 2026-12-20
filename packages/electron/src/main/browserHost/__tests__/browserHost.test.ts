// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { brotliCompressSync } from 'node:zlib';
import { get as httpGet } from 'node:http';
import { stat } from 'node:fs/promises';
import { createPhonePush } from '../browserPush';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserHostHandler, startBrowserHosts, type BrowserHostServices } from '../browserHost';
import { notifyBrowserGitChange } from '../browserWorkspaceEvents';

const token = 'a'.repeat(64);
let root: string;
let workspacePath: string;
let rendererPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'browser-host-test-'));
  workspacePath = join(root, 'workspace');
  rendererPath = join(root, 'renderer');
  await mkdir(workspacePath);
  workspacePath = await realpath(workspacePath);
  await mkdir(rendererPath);
  await writeFile(join(rendererPath, 'browser-host.html'), '<head><script src="./prism.js"></script></head><main>Sessions</main>');
  await writeFile(join(rendererPath, 'prism.js'), 'window.Prism = {};');
  await writeFile(join(workspacePath, 'example.pdf'), '%PDF-1.4');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(fileLinkPaths?: string[]) {
  const services = {
    getAppearance: vi.fn(async () => ({ theme: 'dark' })),
    listSessions: vi.fn(async () => [{ id: 'local', title: 'Local session' }]),
    hasSession: vi.fn(async (id: string) => id === 'local'),
    getSession: vi.fn(async (id: string): ReturnType<BrowserHostServices['getSession']> => id === 'local'
      ? {
        id, provider: 'openai-codex', createdAt: 1, updatedAt: 1,
        messages: [{
          id: 1, sequence: 1, createdAt: new Date(0), type: 'interactive_prompt', subagentId: null,
          interactivePrompt: {
            promptType: 'permission_request', requestId: 'pending', status: 'pending', toolName: 'Read',
            rawCommand: 'read README.md', pattern: 'README.md', patternDisplayName: 'README.md',
            isDestructive: false, warnings: [],
          },
        }],
      }
      : null),
    antigravityLogin: {
      start: vi.fn(async () => ({ id: 'login-1', url: 'https://accounts.google.com/o/oauth2/auth' })),
      finish: vi.fn(async () => undefined),
    },
    openCodeLogin: {
      startOAuth: vi.fn(async () => ({
        id: 'oc-login-1',
        verificationUrl: 'https://opencode.ai/console/auth/device?code=ABCD-1234',
        userCode: 'ABCD-1234',
        expiresIn: 600,
      })),
      pollOAuth: vi.fn(async (id: string) => ({ id, status: 'completed' as const })),
      loginApiKey: vi.fn(async () => ({ success: true, message: 'Connected to OpenCode Go.' })),
    },
    interruptSession: vi.fn(async () => ({ success: true })),
    sendQueuedPromptNow: vi.fn(async () => ({ success: true })),
    queuePrompt: vi.fn(async () => ({ id: 'queued-1', createdAt: 1234 })),
    saveDraft: vi.fn(async () => true),
    respondToPermission: vi.fn(async () => ({ success: true })),
    listExtensions: vi.fn(async () => [{ id: 'pdf-viewer', name: 'PDF Viewer', version: '1.0.0', enabled: true }]),
    readRailStatus: vi.fn(async () => ({ claude: null, codex: null, gemini: null, vibe: null, opencode: null, badges: {} })),
    readPanelAssets: vi.fn(async (id: string) => id === 'example.extension' ? { source: 'export const panels = {};', css: '' } : null),
    callPanelTool: vi.fn(async () => ({ ready: true })),
    invokePanel: vi.fn(async () => ({ success: true })),
    listAutomations: vi.fn(async () => 'No automations'),
    createAutomation: vi.fn(async () => 'Automation scheduled'),
  };
  const handle = createBrowserHostHandler({ token, workspacePath, pdfPath: 'example.pdf', rendererPath, fileLinkPaths }, services);
  const request = (path: string, method = 'GET', authorized = true) => handle(new Request(
    `http://127.0.0.1:17864${path}`,
    { method, headers: authorized ? { authorization: `Bearer ${token}` } : {} },
  ));
  const post = (path: string, data: unknown) => handle(new Request(`http://127.0.0.1:17864${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  }));
  return { request, post, services, handle };
}

describe('browser host', () => {
  it('serves phone permission previews without downloading the transcript', async () => {
    const { request } = setup();
    const response = await request('/api/sessions/local?permissions=1');
    expect(await response.json()).toEqual([expect.objectContaining({ requestId: 'pending' })]);
  });

  it('opens at the fifth latest human prompt even when one turn exceeds twenty rows', async () => {
    const { request, services } = setup();
    const session = (await services.getSession('local'))!;
    const row = { ...session.messages[0], type: 'user_message' as const, interactivePrompt: undefined };
    session.messages = [
      ...Array.from({ length: 6 }, () => row),
      { ...row, promptActor: 'agent' as const },
      { ...row, promptActor: 'system' as const },
      { ...row, promptOrigin: 'interactive-question' },
      ...Array.from({ length: 25 }, () => ({ ...row, type: 'tool_call' as const })),
      { ...row, type: 'assistant_message' as const },
    ].map((message, index) => ({ ...message, id: index + 1, sequence: index + 1 }));
    vi.mocked(services.getSession).mockResolvedValue(session);
    const page = await (await request('/api/sessions/local?window=latest')).json();
    expect(page.messages.map((m: { id: number }) => m.id)).toEqual(session.messages.slice(1).map(m => m.id));
    expect(page.hasOlder).toBe(true);
    const older = await (await request('/api/sessions/local?window=2&older=1')).json();
    expect(older.messages).toHaveLength(session.messages.length);
    expect(older.hasOlder).toBe(false);
  });

  it('pages only on demand and transfers only changed rows on refresh', async () => {
    const { handle, services } = setup();
    const session = (await services.getSession('local'))!;
    session.messages = Array.from({ length: 60 }, (_, i) => ({
      ...session.messages[0], id: i + 1, sequence: i + 1, interactivePrompt: undefined,
      type: i % 4 === 0 ? 'user_message' : 'assistant_message',
    }));
    vi.mocked(services.getSession).mockResolvedValue(session);
    const read = (window: string, previous?: Response) => handle(new Request(
      'http://127.0.0.1:17864/api/sessions/local?window=' + window,
      { headers: { authorization: 'Bearer ' + token, ...(previous && { 'if-none-match': previous.headers.get('etag')! }) } },
    ));
    const first = await read('latest');
    const page = await first.json();
    expect(page.messages).toHaveLength(20);
    expect(page.messages[0].id).toBe(41);
    expect(page.hasOlder).toBe(true);
    expect((await read('41', first)).status).toBe(304);
    const older = await read('41&older=1', first);
    const next = await older.json();
    expect(next.messages).toHaveLength(20);
    expect(next.messages[0].id).toBe(21);
    expect(next.order).toHaveLength(40);
    session.messages[50].createdAt = new Date(123);
    session.messages.push({ ...session.messages[0], id: 61, sequence: 61 });
    const live = await read('21', older);
    const delta = await live.json();
    expect(delta.messages.map((m: { id: number }) => m.id)).toEqual([51, 61]);
    expect(delta.order).toHaveLength(41);
    const last = await (await read('21&older=1', live)).json();
    expect(last.messages).toHaveLength(20);
    expect(last.hasOlder).toBe(false);
  });

  it('starts and completes Google sign-in from the usage bubble without a session', async () => {
    const { request, post, services } = setup();
    const path = '/api/antigravity-login';
    expect((await request(path, 'POST', false)).status).toBe(401);
    expect((await request(path)).status).toBe(405);
    expect(await (await post(path, {})).json()).toEqual({
      id: 'login-1', url: 'https://accounts.google.com/o/oauth2/auth',
    });
    expect(services.antigravityLogin.start).toHaveBeenCalledWith(undefined);
    expect(services.getSession).not.toHaveBeenCalled();
    expect((await post(path + '/complete', { id: 'login-1', code: 'code' })).status).toBe(200);
    expect(services.antigravityLogin.finish).toHaveBeenCalledWith(undefined, 'login-1', 'code');
  });

  it('only serves Antigravity sign-in on an authenticated Antigravity session', async () => {
    const { request, post, services } = setup();
    const path = '/api/sessions/local/antigravity-login';
    expect((await request(path, 'POST', false)).status).toBe(401);
    expect((await post('/api/sessions/other/antigravity-login', {})).status).toBe(404);
    expect((await post(path, {})).status).toBe(404);
    expect(services.antigravityLogin.start).not.toHaveBeenCalled();

    services.getSession.mockResolvedValue({
      id: 'local', provider: 'antigravity-acp', createdAt: 1, updatedAt: 1,
      messages: [], antigravityAuthRequired: true,
    });
    expect((await (await request('/api/sessions/local')).json()).antigravityAuthRequired).toBe(true);
    const response = await post(path, {});
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ id: 'login-1', url: 'https://accounts.google.com/o/oauth2/auth' });

    expect((await post(path + '/complete', { id: 'login-1', code: 'code\nsecond' })).status).toBe(400);
    expect(services.antigravityLogin.finish).not.toHaveBeenCalled();
    expect((await post(path + '/complete', { id: 'login-1', code: ' code ' })).status).toBe(200);
    expect(services.antigravityLogin.finish).toHaveBeenCalledWith('local', 'login-1', 'code');
  });

  it('authenticates rail status and validates usage refresh targets', async () => {
    const { request, services } = setup();
    expect((await request('/api/rail-status', 'GET', false)).status).toBe(401);
    expect((await request('/api/rail-status?refresh=unknown')).status).toBe(400);
    expect(services.readRailStatus).not.toHaveBeenCalled();
    expect(await (await request('/api/rail-status?refresh=vibe')).json()).toEqual({
      claude: null, codex: null, gemini: null, vibe: null, opencode: null, badges: {},
    });
    expect(services.readRailStatus).toHaveBeenCalledWith('vibe');
  });

  it('only reuses authenticated panel code while the source and style are unchanged', async () => {
    const { handle, request, services } = setup();
    const path = '/api/extensions/example.extension/panel';
    const initial = await request(path);
    expect(initial.headers.get('cache-control')).toBe('no-store');
    const mobile = await request(path + '?view=phone');
    expect(mobile.headers.get('cache-control')).toBe('private, no-cache');
    expect(mobile.headers.get('vary')).toContain('Authorization');
    expect(services.readPanelAssets).toHaveBeenLastCalledWith('example.extension', true);
    const headers = { 'if-none-match': initial.headers.get('etag')! };
    const check = (auth = true) => handle(new Request('http://127.0.0.1:17864' + path, {
      headers: { ...headers, ...(auth && { authorization: 'Bearer ' + token }) },
    }));
    expect((await check(false)).status).toBe(401);
    expect((await check()).status).toBe(304);
    services.readPanelAssets.mockResolvedValueOnce({ source: 'export const panels = {};', css: 'p {}' });
    expect((await (await check()).json()).css).toBe('p {}');
    services.readPanelAssets.mockResolvedValueOnce(null);
    expect((await check()).status).toBe(404);
  });

  it('authenticates appearance, extension assets and extension tool calls', async () => {
    const { request, post, services } = setup();
    expect((await request('/api', 'GET', false)).status).toBe(401);
    expect((await (await request('/api')).json()).appearance).toEqual({ theme: 'dark' });
    const page = await request('/', 'GET', false);
    const html = await page.text();
    expect(html).toContain('<script src="./prism.js"></script>');
    expect(await (await request('/prism.js', 'GET', false)).text()).toBe('window.Prism = {};');
    const nonce = /name="extension-import-map" content="([^"]+)"/.exec(html)?.[1];
    expect(nonce).toBeTruthy();
    expect(page.headers.get('Content-Security-Policy')).toContain(`'nonce-${nonce}'`);
    expect((await request('/api/extensions/example.extension/panel', 'GET', false)).status).toBe(401);
    expect(services.readPanelAssets).not.toHaveBeenCalled();
    expect((await request('/api/extensions/unknown/panel')).status).toBe(404);
    expect((await (await request('/api/extensions/example.extension/panel')).json()).source).toContain('export');
    expect((await request('/api/extensions/example.extension/tool', 'POST', false)).status).toBe(401);
    expect((await post('/api/extensions/example.extension/tool', { toolName: 'example.status', args: [] })).status).toBe(400);
    expect(services.callPanelTool).not.toHaveBeenCalled();
    expect(await (await post('/api/extensions/example.extension/tool', {
      toolName: 'example.status', args: { verbose: true },
    })).json()).toEqual({ result: { ready: true } });
    expect(services.callPanelTool).toHaveBeenCalledWith('example.extension', 'example.status', { verbose: true });
    expect((await request('/api/extensions/example.extension/invoke', 'POST', false)).status).toBe(401);
    expect((await post('/api/extensions/example.extension/invoke', { channel: 'sessions:list', args: {} })).status).toBe(400);
    expect(services.invokePanel).not.toHaveBeenCalled();
    expect(await (await post('/api/extensions/example.extension/invoke', {
      channel: 'sessions:list', args: [workspacePath],
    })).json()).toEqual({ result: { success: true } });
    expect(services.invokePanel).toHaveBeenCalledWith('example.extension', 'sessions:list', [workspacePath]);
  });
  it('reports invalid configuration without including its contents', async () => {
    const configPath = join(root, 'config.json');
    await writeFile(configPath, `{"token": "${token}" invalid}`);
    await expect(startBrowserHosts(configPath, rendererPath, () => setup().services))
      .rejects.toThrow(/^Browser host configuration is not valid JSON$/);
  });

  it('signs in from the loopback page with an automatically generated workspace credential', async () => {
    const { services } = setup();
    const handle = createBrowserHostHandler({ auth: 'loopback', workspacePath, rendererPath }, services);
    const url = 'http://127.0.0.1:17865';
    const page = await handle(new Request(url));
    const key = /name="browser-host-loopback-token" content="([a-f0-9]{64})"/.exec(await page.text())?.[1];
    expect(key).toHaveLength(64);
    expect(page.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect((await handle(new Request(url, { headers: { origin: 'https://other.test' } }))).status).toBe(403);
    expect((await handle(new Request('http://192.168.1.84:17865/'))).status).toBe(403);
    expect((await handle(new Request(url + '/api/sessions'))).status).toBe(401);
    expect(services.listSessions).not.toHaveBeenCalled();
    const headers = { authorization: `Bearer ${key}` };
    const sessions = await handle(new Request(url + '/api/sessions', { headers }));
    expect(await sessions.json()).toEqual([{ id: 'local', title: 'Local session' }]);
    const other = createBrowserHostHandler({ auth: 'loopback', workspacePath, rendererPath }, services);
    expect((await other(new Request(url + '/api/sessions', { headers }))).status).toBe(401);
  });

  it('enables and revokes a managed phone address without restarting other hosts', async () => {
    const configPath = join(root, 'managed.json');
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (!address || typeof address === 'string') throw Error('Missing test port');
    const { port } = address;
    await writeFile(configPath, JSON.stringify([{ workspacePath, token, port, managePhone: true }]));
    const [host] = await startBrowserHosts(configPath, rendererPath, () => setup().services);
    const request = (key: string) => new Promise<number | undefined>((resolve, reject) => {
      httpGet({ hostname: '127.0.0.1', port, path: '/api', headers: {
        host: 'desk.test.ts.net', authorization: 'Bearer ' + key,
      } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    try {
      expect(await request(token)).toBe(403);
      await host.phone!.change('https://desk.test.ts.net');
      expect(await request(host.phone!.token())).toBe(200);
      const old = host.phone!.token();
      await host.phone!.change(undefined);
      expect(await request(old)).toBe(403);
      await host.phone!.change('https://desk.test.ts.net');
      expect(await request(old)).toBe(401);
      expect(await request(host.phone!.token())).toBe(200);
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
      await writeFile(configPath, '[]');
      await expect(host.phone!.change(undefined)).rejects.toThrow('changed');
    } finally { host.close(); }
    await writeFile(configPath, JSON.stringify({ auth: 'loopback', workspacePath, port, managePhone: true }));
    await expect(startBrowserHosts(configPath, rendererPath, () => setup().services)).rejects.toThrow('token');
  });

  it('rechecks the trusted phone for each request and keeps the host token out of HTML', async () => {
    const phoneOrigin = 'https://desk.example.ts.net';
    const trustedPhone = { id: 'android', owner: 54, name: 'Phone' };
    const handle = createBrowserHostHandler({ token, workspacePath, rendererPath, phoneOrigin, managePhone: true, trustedPhone }, setup().services);
    const allow = vi.fn(async () => true);
    const page = await handle(new Request(phoneOrigin), allow);
    const html = await page.text();
    expect(html).toContain('browser-host-trusted-phone');
    expect(html).not.toContain(token);
    expect(html).not.toContain('browser-host-loopback-token');
    const request = () => new Request(phoneOrigin + '/api', { headers: { authorization: 'Bearer phone-device' } });
    expect((await handle(request(), allow)).status).toBe(200);
    expect((await handle(request())).status).toBe(401);
    expect((await handle(new Request(phoneOrigin + '/api'), allow)).status).toBe(401);
    allow.mockResolvedValue(false);
    expect((await handle(request(), allow)).status).toBe(401);
    expect(await (await handle(new Request(phoneOrigin), allow)).text()).not.toContain('browser-host-trusted-phone');
    expect((await handle(new Request(phoneOrigin + '/api', { headers: { authorization: 'Bearer ' + token } }), allow)).status).toBe(200);
    expect((await handle(new Request('http://127.0.0.1/api', { headers: { authorization: 'Bearer phone-device' } }), async () => true)).status).toBe(401);
  });

  it('only serves phone APIs behind the configured HTTPS host and a valid token', async () => {
    const phoneOrigin = 'https://desk.example.ts.net';
    const { services } = setup();
    const configPath = join(root, 'phone.json');
    for (const invalid of [{ auth: 'loopback', phoneOrigin }, { token, phoneOrigin: 'https://desk.example.ts.net.evil' },
      { token, phoneOrigin: 'http://desk.example.ts.net' }]) {
      await writeFile(configPath, JSON.stringify({ workspacePath, ...invalid }));
      await expect(startBrowserHosts(configPath, rendererPath, () => services)).rejects.toThrow('Phone access');
    }
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (!address || typeof address === 'string') throw Error('Missing test port');
    const { port } = address;
    await writeFile(configPath, JSON.stringify({ workspacePath, port, phoneOrigin, token }));
    await writeFile(join(rendererPath, 'manifest.webmanifest'), '{}');
    const [host] = await startBrowserHosts(configPath, rendererPath, () => services);
    const headers = { host: new URL(phoneOrigin).host, origin: phoneOrigin, 'x-forwarded-proto': 'https' };
    const auth = { ...headers, authorization: 'Bearer ' + token };
    const get = (path: string, values: Record<string, string>) => new Promise<{ code?: number; text: string }>((resolve, reject) => {
      httpGet({ hostname: '127.0.0.1', port, path, headers: values }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ code: res.statusCode, text }));
      }).on('error', reject);
    });
    try {
      expect((await get('/', headers)).text).not.toContain('browser-host-loopback-token');
      expect((await get('/manifest.webmanifest', headers)).code).toBe(200);
      const source = 'export const content = "'.padEnd(4000, 'a') + '";';
      await mkdir(join(rendererPath, 'assets'));
      await writeFile(join(rendererPath, 'assets', 'main-AbcDef23.js'), source);
      const asset = 'http://127.0.0.1:' + port + '/assets/main-AbcDef23.js';
      const zipped = await fetch(asset, { headers: { 'accept-encoding': 'gzip' } });
      expect(zipped.headers.get('cache-control')).toContain('immutable');
      expect(zipped.headers.get('content-encoding')).toBe('gzip');
      expect(zipped.headers.get('vary')).toBe('Accept-Encoding');
      expect(await zipped.text()).toBe(source);
      await writeFile(join(rendererPath, 'assets', 'main-AbcDef23.js.br'), brotliCompressSync(source));
      const compact = await fetch(asset, { headers: { 'accept-encoding': 'gzip, br' } });
      expect(compact.headers.get('content-encoding')).toBe('br');
      expect(await compact.text()).toBe(source);
      const plain = await fetch(asset, { headers: { 'accept-encoding': 'gzip;q=0' } });
      expect(plain.headers.has('content-encoding')).toBe(false);
      expect(await plain.text()).toBe(source);
      const pending = Promise.withResolvers<{ source: string; css: string }>();
      services.readPanelAssets.mockReturnValueOnce(pending.promise);
      const aborted = httpGet({ hostname: '127.0.0.1', port, path: '/api/extensions/example.extension/panel',
        headers: { ...auth, 'accept-encoding': 'gzip' } });
      aborted.on('error', () => {}); // The client deliberately hangs up before headers.
      await vi.waitFor(() => expect(services.readPanelAssets).toHaveBeenCalled());
      await new Promise<void>(resolve => { aborted.once('close', resolve); aborted.destroy(); });
      pending.resolve({ source, css: '' });
      expect((await get('/manifest.webmanifest', headers)).code).toBe(200);
      expect((await fetch(new URL('/', asset))).headers.get('cache-control')).toBe('no-store');
      expect((await get('/api/phone-push', headers)).code).toBe(401);
      expect((await get('/api', { ...auth, origin: 'https://another.example.ts.net' })).code).toBe(403);
      expect((await get('/api', { ...auth, host: 'another.example.ts.net' })).code).toBe(403);
      expect(JSON.parse((await get('/api', auth)).text).phonePush).toBe(true);
      expect(JSON.parse((await get('/api/phone-push', auth)).text).publicKey).toHaveLength(87);
      const local = createBrowserHostHandler({ auth: 'loopback', workspacePath, rendererPath }, services);
      expect((await local(new Request('http://127.0.0.1/', { headers: { 'x-forwarded-for': '100.1.1.1' } }))).status).toBe(403);
    } finally { host.close(); }
  });

  it('confirms explicit enrollment through the push provider and silently restores matching devices', async () => {
    const send = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc-_:1',
      keys: { auth: 'a'.repeat(22), p256dh: 'b'.repeat(87) } };
    const push = await createPhonePush(join(root, 'push'), 'https://desk.example.ts.net', workspacePath,
      token, async () => ({ desk: 0, sessions: [] }), send);
    try {
      send.mockRejectedValueOnce({ statusCode: 410 });
      await expect(push.subscribe(sub, true, true)).rejects.toThrow();
      await push.subscribe(sub, true, true);
      expect(send).toHaveBeenLastCalledWith(sub, 'subscribed', expect.anything());
      await push.subscribe(sub, true);
      expect(send).toHaveBeenCalledTimes(2);
    } finally { push.close(); }
  });

  it('restricts push targets, deduplicates attention and retires lost devices and rotated keys', async () => {
    const file = join(root, 'push');
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc-_:1',
      keys: { auth: 'a'.repeat(22), p256dh: 'b'.repeat(87) } };
    const read = vi.fn(async () => ({ desk: 1, sessions: ['one'] }));
    const send = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
    const create = (key: string) => createPhonePush(file, 'https://desk.example.ts.net', workspacePath, key, read, send);
    const push = await create(token);
    try {
      await expect(push.subscribe({ ...sub, endpoint: 'https://fcm.googleapis.com@localhost/fcm/send/abc' }, true)).rejects.toThrow();
      await push.poll();
      expect(read).not.toHaveBeenCalled();
      await push.subscribe(sub, true);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      await push.poll();
      await push.poll();
      expect(send).toHaveBeenCalledTimes(1);
      read.mockResolvedValue({ desk: 1, sessions: ['two'] });
      await push.poll();
      expect(send).toHaveBeenCalledTimes(2);
      read.mockResolvedValue({ desk: 2, sessions: ['two'] });
      send.mockRejectedValueOnce({ statusCode: 410 });
      await push.poll();
      await push.poll();
      expect(send).toHaveBeenCalledTimes(3);
      await push.subscribe(sub, true);
    } finally { push.close(); }
    const rotated = await create('b'.repeat(64));
    try {
      expect(rotated.publicKey).not.toBe(push.publicKey);
      await rotated.poll();
      expect(send).toHaveBeenCalledTimes(3);
    } finally { rotated.close(); }
  });

  it('binds each configured workspace to its own loopback port and token', async () => {
    const secondWorkspace = join(root, 'nimbalyst');
    await mkdir(secondWorkspace);
    const listeners = [createServer(), createServer()];
    const ports = await Promise.all(listeners.map((server) => new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') reject(new Error('No test port'));
        else resolve(address.port);
      });
    })));
    await Promise.all(listeners.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));

    const secondToken = 'b'.repeat(64);
    const configPath = join(root, 'browser-host.json');
    await writeFile(configPath, JSON.stringify([
      { workspacePath, port: ports[0], token, fileLinkPaths: [join(workspacePath, 'example.pdf')] },
      { workspacePath: secondWorkspace, port: ports[1], token: secondToken },
    ]));
    const attached = join(root, 'attached');
    const folders = [workspacePath];
    const hosts = await startBrowserHosts(configPath, rendererPath, (path) => ({
      ...setup().services,
      getWorkspaceFolders: () => path === workspacePath ? folders : [path],
      listSessions: async () => [{ id: 'local', title: path }],
    }));
    try {
      const sessions = (port: number, key: string) =>
        fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: { authorization: `Bearer ${key}` } });
      expect(await (await sessions(ports[0], token)).json()).toEqual([{ id: 'local', title: workspacePath }]);
      expect(await (await sessions(ports[1], secondToken)).json()).toEqual([{ id: 'local', title: secondWorkspace }]);
      expect((await sessions(ports[0], secondToken)).status).toBe(401);
      expect((await sessions(ports[1], token)).status).toBe(401);
      const fileLink = (port: number, key: string) => fetch(
        `http://127.0.0.1:${port}/api/file-link?` + new URLSearchParams({ path: join(workspacePath, 'example.pdf') }),
        { headers: { authorization: `Bearer ${key}` } },
      );
      expect(await (await fileLink(ports[0], token)).text()).toBe('%PDF-1.4');
      expect((await fileLink(ports[1], secondToken)).status).toBe(404);
      const workspaceEvents = (port: number, key: string) =>
        fetch(`http://127.0.0.1:${port}/api/workspace-events`, { headers: { authorization: `Bearer ${key}` } });
      expect((await workspaceEvents(ports[0], secondToken)).status).toBe(401);
      expect(await (await workspaceEvents(ports[0], token)).json()).toEqual({ folders: [workspacePath], gitRevision: 0 });
      folders.push(attached);
      notifyBrowserGitChange(join(attached, 'nested-repo'));
      expect(await (await workspaceEvents(ports[0], token)).json()).toEqual({
        folders: [workspacePath, attached], gitRevision: 1,
      });
      expect(await (await workspaceEvents(ports[1], secondToken)).json()).toEqual({ folders: [secondWorkspace], gitRevision: 0 });
    } finally {
      for (const host of hosts) host.close();
    }
  });

  it('serves the browser entry and requires authentication for session and file data', async () => {
    const { request, services } = setup();
    expect(await (await request('/', 'GET', false)).text()).toContain('<main>Sessions</main>');
    expect((await request('/api/sessions', 'GET', false)).status).toBe(401);
    expect((await request('/api/pdf', 'GET', false)).status).toBe(401);
    expect(services.listSessions).not.toHaveBeenCalled();
    expect(await (await request('/api/sessions')).json()).toEqual([{ id: 'local', title: 'Local session' }]);
    expect(await (await request('/api/pdf')).text()).toBe('%PDF-1.4');
  });

  it('downloads only files shared with the authenticated browser workspace', async () => {
    await mkdir(join(root, 'shared'));
    const shared = await realpath(join(root, 'shared'));
    const mock = join(shared, 'AWM mock.html');
    const privateFile = join(workspacePath, 'example.pdf');
    const escaped = join(shared, 'escaped.pdf');
    await writeFile(mock, '<h1>AWM mock</h1>');
    await symlink(privateFile, escaped);
    const { request } = setup([shared]);
    const link = (path: string) => '/api/file-link?' + new URLSearchParams({ path });

    expect((await request(link(mock), 'GET', false)).status).toBe(401);
    expect((await setup().request(link(mock))).status).toBe(404);
    expect((await request(link(privateFile))).status).toBe(404);
    expect((await request(link(escaped))).status).toBe(404);
    expect((await request(link(shared))).status).toBe(404);
    expect((await request(link('AWM mock.html'))).status).toBe(404);
    const downloaded = await request(link(mock));
    expect(downloaded.headers.get('content-disposition')).toBe('attachment');
    expect(downloaded.headers.get('content-type')).toBe('application/octet-stream');
    expect(downloaded.headers.get('cache-control')).toBe('no-store');
    expect(await downloaded.text()).toBe('<h1>AWM mock</h1>');
    expect((await setup([await realpath(privateFile)]).request(link(privateFile))).status).toBe(200);
  });

  it('limits phone history to recent chats, pinned and active work with their ancestors', async () => {
    const { request, services } = setup();
    const ago = (hours: number) => Date.now() - hours * 3600000;
    const history = [
      { id: 'group', updatedAt: ago(80), sessionType: 'workstream' },
      { id: 'today', updatedAt: ago(23), parentSessionId: 'group' },
      { id: 'yesterday', updatedAt: ago(25) },
      { id: 'pinned', updatedAt: ago(72), isPinned: true },
      { id: 'active', updatedAt: ago(75), processing: true },
      { id: 'waiting', updatedAt: ago(76), hasPendingInteractivePrompt: true },
      { id: 'hidden', updatedAt: ago(1), isArchived: true, hasPendingInteractivePrompt: true },
    ];
    Object.assign(services, { listSessionHistory: async () => history });
    const path = '/api/session-history?view=phone&';
    expect(await (await request(path + 'count=1')).json()).toEqual({ waiting: 1 });
    const day = await (await request(path + 'days=1')).json();
    expect(day.sessions.map((row: { id: string }) => row.id)).toEqual(['group', 'today', 'pinned', 'active', 'waiting']);
    expect(day.hasOlder).toBe(true);
    expect((await (await request(path + 'days=2')).json()).hasOlder).toBe(false);
    expect((await (await request(path + 'days=all')).json()).sessions).toHaveLength(6);
    expect((await request(path + 'days=0')).status).toBe(400);
  });

  it.each(['active', 'phone'])('revalidates %s session history only after authentication', async view => {
    const { request, services, handle } = setup();
    const history = [{
      id: 'local', title: 'Local session', provider: 'codex', sessionType: 'session',
      workspaceId: '/example', worktreeId: null, parentSessionId: null,
      childCount: 0, uncommittedCount: 0, createdAt: 1, updatedAt: 2,
      messageCount: 0, isArchived: false, isPinned: true, processing: true,
    }];
    const listSessionHistory = vi.fn(async () => history);
    Object.assign(services, { listSessionHistory });
    expect((await request('/api/session-history', 'GET', false)).status).toBe(401);
    expect(listSessionHistory).not.toHaveBeenCalled();
    const current = history[0];
    history.push({ ...current, id: 'archived', isArchived: true });
    const all = await request('/api/session-history');
    expect(await all.json()).toEqual(history);
    expect(all.headers.get('etag')).toBeTruthy();
    expect(listSessionHistory).toHaveBeenLastCalledWith(true);
    const path = '/api/session-history?view=' + view;
    const initial = await request(path);
    expect(await initial.json()).toEqual([current]);
    expect(listSessionHistory).toHaveBeenLastCalledWith(false);
    const headers = { 'if-none-match': initial.headers.get('etag')! };
    const check = () => handle(new Request('http://127.0.0.1:17864' + path, {
      headers: { ...headers, authorization: 'Bearer ' + token },
    }));
    expect((await handle(new Request('http://127.0.0.1:17864' + path, { headers }))).status).toBe(401);
    expect((await check()).status).toBe(304);
    current.processing = false;
    expect(await (await check()).json()).toEqual([current]);
    expect(services.listSessions).not.toHaveBeenCalled();
  });

  it('checks workspace membership before sending an interrupt', async () => {
    const { request, services } = setup();
    expect((await request('/api/sessions/outside', 'GET')).status).toBe(404);
    expect((await request('/api/sessions/outside/interrupt', 'POST')).status).toBe(404);
    expect(services.interruptSession).not.toHaveBeenCalled();
    expect((await request('/api/sessions/local')).status).toBe(200);
    expect((await request('/api/sessions/local/interrupt', 'POST')).status).toBe(200);
    expect(services.interruptSession).toHaveBeenCalledWith('local');
  });

  it('returns persisted context usage without exposing private session metadata', async () => {
    const { request, services } = setup();
    const session = (await services.getSession('local'))!;
    const tokenUsage = {
      inputTokens: 8100, outputTokens: 90, totalTokens: 8190, contextWindow: 200000,
      currentContext: { tokens: 8100, contextWindow: 200000 },
    };
    const metadata = { tokenUsage, providerSessionId: 'private-session-id' };
    services.getSession.mockResolvedValue({ ...session, metadata });

    const response = await (await request('/api/sessions/local')).json();
    expect(response.tokenUsage).toEqual(tokenUsage);
    expect(response.metadata).toEqual({});
  });

  it('returns an empty response for unchanged session snapshots and delivers updates', async () => {
    const { handle, request, services } = setup();
    const initial = await request('/api/sessions/local');
    const etag = initial.headers.get('etag');
    expect(etag).toBeTruthy();
    const conditional = (authorized = true) => handle(new Request('http://127.0.0.1:17864/api/sessions/local', {
      headers: { 'if-none-match': etag!, ...(authorized ? { authorization: `Bearer ${token}` } : {}) },
    }));
    expect((await conditional(false)).status).toBe(401);
    const unchanged = await conditional();
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe('');
    expect(unchanged.headers.get('cache-control')).toBe('no-store');
    const existing = (await services.getSession('local'))!;
    services.getSession.mockResolvedValue({ ...existing, processing: true });
    const changed = await conditional();
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect((await changed.json()).processing).toBe(true);
  });

  it('sends a queued prompt now only for a valid request in the current workspace', async () => {
    const { request, post, services } = setup();
    expect((await request('/api/sessions/local/send-now', 'POST', false)).status).toBe(401);
    expect((await post('/api/sessions/outside/send-now', { promptId: 'queued-1' })).status).toBe(404);
    expect((await post('/api/sessions/local/send-now', { promptId: '' })).status).toBe(400);
    expect(services.sendQueuedPromptNow).not.toHaveBeenCalled();
    expect((await post('/api/sessions/local/send-now', { promptId: 'queued-1' })).status).toBe(202);
    expect(services.sendQueuedPromptNow).toHaveBeenCalledExactlyOnceWith('local', 'queued-1');
    services.sendQueuedPromptNow.mockResolvedValueOnce({ success: false });
    expect((await post('/api/sessions/local/send-now', { promptId: 'missing' })).status).toBe(409);
    expect(services.getSession).not.toHaveBeenCalled();
  });

  it('serves session panel state and keeps model metadata and drafts scoped', async () => {
    const { request, post, services } = setup();
    const existing = await services.getSession('local');
    const metadata = { effortLevel: 'high', unrelatedHostData: 'private' };
    services.getSession.mockResolvedValueOnce({
      ...existing!, model: 'openai-codex:gpt-5.4', mode: 'agent', processing: true, metadata,
    });
    const snapshot = await (await request('/api/sessions/local')).json();
    expect(snapshot).toMatchObject({
      model: 'openai-codex:gpt-5.4', mode: 'agent', processing: true, metadata: { effortLevel: 'high' },
    });
    expect(snapshot.metadata).not.toHaveProperty('unrelatedHostData');
    expect((await request('/api/sessions/local/draft', 'POST', false)).status).toBe(401);
    expect((await post('/api/sessions/outside/draft', { draft: 'outside' })).status).toBe(404);
    expect((await post('/api/sessions/local/draft', { draft: 42 })).status).toBe(400);
    expect(services.saveDraft).not.toHaveBeenCalled();
    expect((await post('/api/sessions/local/draft', { draft: '' })).status).toBe(200);
    expect(services.saveDraft).toHaveBeenCalledWith('local', '');
  });

  it('queues browser clipboard images only for sessions in the selected workspace', async () => {
    const { post, services } = setup();
    const image = { filename: 'clipboard.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' };
    const payload = { prompt: 'Describe this', images: [image] };
    expect((await post('/api/sessions/outside/prompt', payload)).status).toBe(404);
    expect((await post('/api/sessions/local/prompt', {
      ...payload, images: [{ ...image, mimeType: 'text/plain' }],
    })).status).toBe(400);
    expect((await post('/api/sessions/local/prompt', {
      ...payload, images: [{ ...image, base64: '!!!!' }],
    })).status).toBe(400);
    expect(services.queuePrompt).not.toHaveBeenCalled();
    expect((await post('/api/sessions/local/prompt', payload)).status).toBe(202);
    expect(services.queuePrompt).toHaveBeenCalledWith('local', 'Describe this', [image]);
  });

  it('queues only valid prompts for sessions in the selected workspace', async () => {
    const { post, services } = setup();
    expect((await post('/api/sessions/outside/prompt', { prompt: 'Run checks' })).status).toBe(404);
    expect((await post('/api/sessions/local/prompt', { prompt: ' ' })).status).toBe(400);
    expect((await post('/api/sessions/local/prompt', { prompt: 'x'.repeat(65_536) })).status).toBe(400);
    const accepted = await post('/api/sessions/local/prompt', { prompt: '  Run checks  ' });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ success: true, receipt: { id: 'queued-1', createdAt: 1234 } });
    expect(services.queuePrompt).toHaveBeenCalledExactlyOnceWith('local', 'Run checks');
    expect(services.getSession).not.toHaveBeenCalled();
  });

  it('answers pending permissions for the selected session only', async () => {
    const { post, services } = setup();
    expect((await post('/api/sessions/outside/permission', { requestId: 'pending', decision: 'allow' })).status).toBe(404);
    expect((await post('/api/sessions/local/permission', { requestId: 'missing', decision: 'allow' })).status).toBe(409);
    expect((await post('/api/sessions/local/permission', { requestId: 'pending', decision: 'always' })).status).toBe(400);
    expect((await post('/api/sessions/local/permission', { requestId: 'pending', decision: 'deny' })).status).toBe(200);
    expect(services.respondToPermission).toHaveBeenCalledExactlyOnceWith('local', 'pending', 'deny');
  });

  it('exposes installed extension status and forwards validated schedules only', async () => {
    const { post, request, services } = setup();
    expect((await request('/api/extensions', 'GET', false)).status).toBe(401);
    expect(await (await request('/api/extensions')).json()).toEqual([
      { id: 'pdf-viewer', name: 'PDF Viewer', version: '1.0.0', enabled: true },
    ]);
    expect(await (await request('/api/automations')).json()).toEqual({ text: 'No automations' });
    const input = { title: 'Status', prompt: 'Summarize the project', type: 'weekly', time: '12:30' };
    expect((await post('/api/automations', { ...input, days: ['holiday'] })).status).toBe(400);
    expect((await post('/api/automations', { ...input, time: '99:00', days: ['mon'] })).status).toBe(400);
    expect((await post('/api/automations', { ...input, days: ['mon', 'mon', 'fri'] })).status).toBe(201);
    expect(services.createAutomation).toHaveBeenCalledExactlyOnceWith({
      title: 'Status', prompt: 'Summarize the project', schedule: { type: 'weekly', time: '12:30', days: ['mon', 'fri'] },
    });
  });

  it('rejects cross-origin requests, rebinding hosts, and a PDF symlink outside the workspace', async () => {
    const { request, handle } = setup();
    await rm(join(workspacePath, 'example.pdf'));
    await writeFile(join(root, 'private.pdf'), 'private data');
    await symlink(join(root, 'private.pdf'), join(workspacePath, 'example.pdf'));
    expect((await request('/api/pdf')).status).toBe(404);
    expect((await handle(new Request('http://untrusted.test/api/sessions'))).status).toBe(403);
    expect((await handle(new Request('http://127.0.0.1:17864/api/sessions/local/interrupt', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, origin: 'https://untrusted.test' },
    }))).status).toBe(403);
  });
});


it('routes OpenCode rail-status refresh and browser OpenCode login endpoints', async () => {
  const { request, post, services } = setup();

  expect((await request('/api/opencode-login', 'POST', false)).status).toBe(401);
  expect((await request('/api/opencode-login')).status).toBe(405);

  const railRes = await request('/api/rail-status?refresh=opencode');
  expect(railRes.status).toBe(200);
  expect(services.readRailStatus).toHaveBeenCalledWith('opencode');

  const startRes = await post('/api/opencode-login', {});
  expect(startRes.status).toBe(200);
  expect(await startRes.json()).toMatchObject({ id: 'oc-login-1', userCode: 'ABCD-1234' });

  const pollRes = await request('/api/opencode-login/status?id=oc-login-1');
  expect(pollRes.status).toBe(200);
  expect(await pollRes.json()).toMatchObject({ id: 'oc-login-1', status: 'completed' });

  expect((await post('/api/opencode-login/apikey', { apiKey: 'bad\nkey' })).status).toBe(400);
  const keyRes = await post('/api/opencode-login/apikey', { apiKey: 'oc-live-key' });
  expect(keyRes.status).toBe(200);
  expect(services.openCodeLogin.loginApiKey).toHaveBeenCalledWith('oc-live-key');
});
