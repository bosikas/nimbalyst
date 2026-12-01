/**
 * OBSERVED integration test for the privileged broker `registerMcpTools` path.
 *
 * Drives the REAL PrivilegedExtensionHost.handleBrokerRequest -> REAL
 * assertPermission gate -> REAL dispatchBrokerMethod 'registerMcpTools' branch
 * -> REAL backendToolRegistry. Confirms the fan-out the stub used to skip:
 * registered tools land in the registry keyed by the module's workspace, the
 * gate requires `mcp-server-register`, and a denied grant registers nothing.
 *
 * Run from repo root:
 *   npx vitest --run packages/electron/src/main/extensions/__tests__/PrivilegedExtensionHost.broker.registerMcpTools.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { PGlite } from '@electric-sql/pglite';
import { translateAndBind } from '../../database/sqlite/dialectTranslator';
import { resourceSnapshotSql } from '../awmObservations';
import * as windows from '../../window/WindowManager';
import * as settings from '../../utils/store';
import * as relay from '../../mcp/rendererRequest';
import { database } from '../../database/PGLiteDatabaseWorker';
import { issueSessionWakeGrant, revokeSessionWakeGrant } from '../../services/extensionSessions/sessionWakeGrants';

vi.mock('../installedBuildKey', () => ({ installedBuildKey: async () => 'installed-build' }));

// Fuller `electron` mock (importing the host transitively loads WindowManager,
// which touches app.on at module load). Mirrors the logRaw broker test.
vi.mock('electron', async () => {
  const noop = () => {};
  return {
    app: {
      on: vi.fn(),
      once: vi.fn(),
      whenReady: vi.fn(() => Promise.resolve()),
      getPath: (await import('../../../../test-stubs/privateUserData')).testApp.getPath,
      getName: vi.fn(() => 'test-app'),
      getVersion: vi.fn(() => '1.0.0'),
      setName: vi.fn(),
      setPath: vi.fn(),
      quit: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      commandLine: { appendSwitch: vi.fn() },
    },
    BrowserWindow: class FakeBrowserWindow {
      static fromWebContents = vi.fn(() => null);
      static getFocusedWindow = vi.fn(() => null);
      static getAllWindows = vi.fn(() => []);
      on = noop;
    },
    ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
    ipcRenderer: { send: vi.fn(), on: vi.fn(), invoke: vi.fn() },
    dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
    screen: { getPrimaryDisplay: vi.fn(() => ({ workAreaSize: { width: 1920, height: 1080 } })), on: vi.fn() },
    nativeTheme: { on: vi.fn(), shouldUseDarkColors: false },
    nativeImage: { createFromPath: vi.fn(() => ({})), createEmpty: vi.fn(() => ({})) },
    Menu: class FakeMenu { static setApplicationMenu = vi.fn(); static buildFromTemplate = vi.fn(); },
    shell: { openExternal: vi.fn() },
    utilityProcess: { fork: vi.fn() },
  };
});

// Control ONLY the grant lookup; assertPermission stays real.
vi.mock('../permissionGrantStore', async (orig) => {
  const actual = await orig<typeof import('../permissionGrantStore')>();
  return { ...actual, isPermissionGranted: vi.fn() };
});

vi.mock('../../services/extensionSessions/extensionSessionsService', () => ({
  dispatchExtensionSessionsOp: vi.fn(async () => ({ sessionId: 's-1' })),
  setOwnedSessionEventSink: vi.fn(),
}));

vi.mock('../backendPanelBadges', () => ({
  setBackendPanelGutterBadge: vi.fn(async () => {}),
  registerBackendPanelBadgeHandlers: vi.fn(),
  clearBackendPanelGutterBadgesForModule: vi.fn(),
}));

import { PrivilegedExtensionHost } from '../PrivilegedExtensionHost';
import {
  clearBackendPanelGutterBadgesForModule,
  setBackendPanelGutterBadge,
} from '../backendPanelBadges';
import {
  dispatchExtensionSessionsOp,
  setOwnedSessionEventSink,
} from '../../services/extensionSessions/extensionSessionsService';
import { isPermissionGranted } from '../permissionGrantStore';
import {
  getBackendTools,
  getVoiceEnabledBackendTools,
  registerBackendTools,
  _resetBackendToolRegistry,
} from '../../mcp/backendToolRegistry';
import { handleBackendTool } from '../../mcp/tools/backendToolHandler';
import { _resetClaimReceipts } from '../awmClaimReceipts';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';

const grantMock = isPermissionGranted as unknown as ReturnType<typeof vi.fn>;

const ctx = {
  extensionId: 'com.nimbalyst.memory',
  moduleId: 'memory-engine',
  workspacePath: '/ws',
  grantedPermissions: ['mcp-server-register'],
  entryFilePath: '/x/entry.js',
  extensionPath: '/x',
} as const;

function makeManaged(send: (m: unknown) => void) {
  return {
    args: {
      extensionId: 'com.nimbalyst.memory',
      extensionName: 'Nimbalyst Memory',
      extensionPath: '/x',
      module: { id: 'memory-engine' },
      workspacePath: '/ws',
    },
    state: { status: 'running', startedAt: 0, methods: [] },
    grantedPermissions: ['mcp-server-register'],
    runtime: { send, kill: async () => {}, isAlive: () => true },
    pending: new Map(),
    nextRpcId: 1,
  } as unknown as Parameters<any>[0];
}

function drive(
  host: PrivilegedExtensionHost,
  managed: unknown,
  payload: unknown,
  method = 'registerMcpTools',
  caller: unknown = ctx
): Promise<void> {
  return (host as unknown as {
    handleBrokerRequest: (
      m: unknown, c: unknown, r: string, method: string, p: unknown, l: string,
    ) => Promise<void>;
  }).handleBrokerRequest(managed, caller, 'req-1', method, payload, 'test');
}

describe('AWM observations through the privileged broker', () => {
  it.each(['sqlite', 'pglite'])('reads archived owners and foreign executing wakes from one %s snapshot', async engine => {
    const schema = `
      CREATE TABLE ai_sessions(id TEXT, workspace_id TEXT, metadata JSONB, status TEXT, is_archived BOOLEAN);
      CREATE TABLE queued_prompts(id TEXT, session_id TEXT, status TEXT);
      CREATE TABLE ai_session_wakeups(id TEXT, session_id TEXT, workspace_id TEXT, status TEXT);
      INSERT INTO ai_sessions VALUES ('a','/ws','{"sessionOwner":{"extensionId":"com.marius.awm","key":"owner"}}','idle',TRUE),
        ('b','/ws','{}','idle',FALSE);
      INSERT INTO queued_prompts VALUES ('q','b','executing'), ('closed','b','completed');
      INSERT INTO ai_session_wakeups VALUES ('w','a','/ws','firing');`;
    let rows: unknown[];
    if (engine === 'sqlite') {
      const db = new Database(':memory:');
      try {
        db.exec(schema);
        const {sql, binds} = translateAndBind(resourceSnapshotSql, ['com.marius.awm']);
        rows = db.prepare(sql).all(binds as Record<string,string>);
      } finally { db.close(); }
    } else {
      const pg = new PGlite();
      try {
        await pg.exec(schema);
        rows = (await pg.query(resourceSnapshotSql, ['com.marius.awm'])).rows;
      } finally { await pg.close(); }
    }
    expect(rows).toMatchObject([{kind:'queue',id:'q',session_id:'b'}, {kind:'session',id:'a',owner_key:'owner'}, {kind:'wakeup',id:'w'}]);
  });
  const caller = { ...ctx, extensionId: 'com.marius.awm', moduleId: 'awm-runner' };
  const request = () => ({ nonce: randomUUID(), workspacePath: '/ws', hostBuild: 'installed-build', purpose: 'diagnostic', scope: 'workspace' });
  const host = new PrivilegedExtensionHost();
  beforeEach(() => {
    vi.spyOn(settings, 'getExtensionEnabled').mockReturnValue(true);
    for (const key of ['com.marius.sessionarchive::archive-audit', 'com.marius.runtime::runtime-leases', 'com.marius.prreview::pr-review-runner']) {
      (host as any).modules.set(key + '::/ws', { runtime: {}, state: {status:'running'} });
    }
  });
  async function call(op: string, args: unknown, identity: unknown = caller) {
    const sent: any[] = [];
    await drive(host, makeManaged(message => sent.push(message)), { op, args }, 'sessions', identity);
    return sent[0];
  }
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(dispatchExtensionSessionsOp).mockResolvedValue({ sessionId: 's-1' });
  });
  it('binds Archive proof to a live window, fresh private challenge and authenticated caller', async () => {
    const match = { isActive: true, matchedPath: '/ws', window: {} } as ReturnType<typeof windows.findWorkspaceWindowMatch>;
    vi.spyOn(windows, 'findWorkspaceWindowMatch').mockReturnValue(match);
    const renderer = vi.spyOn(relay, 'requestFromRenderer').mockImplementation(async (_window, _channel, payload) => ({
      status: 'responded', response: { ...payload, rendererVersion: '0.19.0', backendVersion: '0.19.0', protocol: 'com.marius.sessionarchive/tree-hold-v1' }
    }));
    const args = { nonce: randomUUID(), workspacePath: '/ws' };
    const backend = vi.spyOn(host, 'request').mockImplementation(async ({params, method}) => ({
      nonce: (params as any).nonce, workspacePath: '/ws', protocol: 'com.marius.sessionarchive/tree-hold-v1',
      backendVersion: method === 'tree_hold_v1' ? '0.19.0' : null,
    }));
    grantMock.mockReturnValue(false);
    expect((await call('probeArchive', args)).kind).toBe('broker-error');
    grantMock.mockReturnValue(true);
    expect((await call('probeArchive', args, ctx)).kind).toBe('broker-error');
    expect((await call('probeArchive', { ...args, workspacePath: '/other' })).kind).toBe('broker-error');
    expect(renderer).not.toHaveBeenCalled();
    expect((await call('probeArchive', args)).result.result).toMatchObject(args);
    expect(renderer.mock.calls[0][2].nonce).not.toBe(args.nonce);
    expect((await call('probeArchive', args)).kind).toBe('broker-error');
    renderer.mockResolvedValueOnce({ status: 'timedOut' });
    expect((await call('probeArchive', { ...args, nonce: randomUUID() })).result.result).toBeNull();
    renderer.mockResolvedValueOnce({ status: 'responded', response: { ...args } });
    expect((await call('probeArchive', { ...args, nonce: randomUUID() })).result.result).toBeNull();
    backend.mockResolvedValueOnce({ backendVersion: '0.18.9' });
    expect((await call('probeArchive', { ...args, nonce: randomUUID() })).result.result).toBeNull();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 61000);
    expect((await call('probeArchive', args)).result.result).toMatchObject(args);
    clock.mockRestore();
    vi.mocked(settings.getExtensionEnabled).mockReturnValue(false);
    expect((await call('probeArchive', { ...args, nonce: randomUUID() })).kind).toBe('broker-error');
  });
  it('requires both authorities, the installed build and the exact owned session roster', async () => {
    grantMock.mockReturnValue(true);
    const rows = [{kind:'session', workspace_id:'/ws', session_id:'s1', id:'s1', status:'idle', owner_key:'awm-run-00000001'},
      {kind:'queue', workspace_id:'/ws', session_id:'foreign', id:'q1', status:'executing', owner_key:null}];
    vi.spyOn(database, 'query').mockResolvedValue({ rows } as never);
    const peer = vi.spyOn(host, 'request').mockImplementation(async ({params}) => ({
      request: params, epoch: 'activation-1', revision: 5, complete: true, callbacks: [], operations: [], leases: ['slot']
    }));
    const token = issueSessionWakeGrant({ extensionId: 'runtime', workspacePath: '/ws' }, 's1');
    try {
      const inspect = async (scope = {}) => (await call('observeResources', { ...request(), ...scope })).result.result;
      expect(await inspect()).toMatchObject({ complete: true, callbacks: ['session-wake-grant'], leases: ['leases','leases'], operations:['queued-prompt'] });
      const run = { scope: 'run', runId: 'run-00000001', ownerKey: 'awm-run-00000001', sessionIds: ['s1'] };
      expect(await inspect(run)).toMatchObject({complete:true, operations:[], evidence:{
        hostEpoch:expect.any(String), peers:[{extensionId:'com.marius.runtime',epoch:'activation-1',revision:5},
          {extensionId:'com.marius.prreview',epoch:'activation-1',revision:5}]}});
      const proof = (params: any) => ({request:params,epoch:'one',revision:2,complete:true,callbacks:[],operations:[],leases:[]});
      for (const change of [{epoch:'restarted'}, {revision:3}, {leases:['new-lease']}]) {
        peer.mockImplementation(async ({params}) => ({...proof(params), ...((params as any).observationPass === 2 ? change : {})}));
        expect((await inspect()).complete).toBe(false);
      }
      peer.mockImplementation(async ({params}) => {
        if ((params as any).observationPass === 1) {
          const scope = { extensionId:'temporary', workspacePath:'/ws' };
          revokeSessionWakeGrant(scope, issueSessionWakeGrant(scope, 'other'));
        }
        return proof(params);
      });
      expect((await inspect()).complete).toBe(false);
      peer.mockImplementation(async ({params}) => proof(params));
      for (const bad of [{...run, sessionIds: []}, {...run, ownerKey: 'other'}, {hostBuild: 'old'}, {extensionId: 'other'}]) {
        expect((await inspect(bad)).complete).toBe(false);
      }
      peer.mockRejectedValueOnce(Error('unavailable'));
      expect((await inspect()).complete).toBe(false);
      peer.mockResolvedValueOnce({ complete: true, callbacks: [], operations: [], leases: [] });
      expect((await inspect()).complete).toBe(false);
    } finally { revokeSessionWakeGrant({ extensionId: 'runtime', workspacePath: '/ws' }, token); }
  });
  it('T4: shows an owned writer its Backlog tools and the claim answer the host relayed', async () => {
    grantMock.mockReturnValue(true);
    _resetBackendToolRegistry();
    _resetClaimReceipts();
    registerBackendTools('/ws', 'com.marius.backlog', 'backlog-client', [
      { name: 'claim_if_status', description: 'claim' }, { name: 'get', description: 'read' }]);
    const owner = (key: string) => ({ workspacePath: '/ws', metadata: { sessionOwner: { extensionId: 'com.marius.awm', key } } });
    const sessions: Record<string, unknown> = { writer: owner('awm-run-00000001'), other: owner('awm-run-00000002'),
      plain: { workspacePath: '/ws', metadata: {} } };
    vi.spyOn(AISessionsRepository, 'get').mockImplementation(async (id: string) => sessions[id] as never);
    const answer = { outcome: 'applied', key: 'AIF-1', status: 'in_progress' };
    vi.spyOn(PrivilegedExtensionHost.prototype, 'request').mockResolvedValue(answer);
    const claim = { key: 'AIF-1', ifStatus: 'todo', status: 'in_progress' };
    for (const sessionId of ['writer', 'plain']) {
      await handleBackendTool('backlog_claim_if_status', 'backlog_claim_if_status', claim, '/ws', { sessionId, caller: 'agent' });
    }
    await handleBackendTool('backlog_get', 'backlog_get', { key: 'AIF-1' }, '/ws', { sessionId: 'writer', caller: 'agent' });
    const read = { workspacePath: '/ws', hostBuild: 'installed-build', sessionId: 'writer', ownerKey: 'awm-run-00000001' };
    const observe = async (over = {}) => (await call('observeClaimTool', { nonce: randomUUID(), ...read, ...over })).result.result;
    expect(await observe()).toMatchObject({ complete: true, sessionId: 'writer', hostEpoch: expect.any(String),
      tools: ['mcp__nimbalyst-backlog__backlog_claim_if_status', 'mcp__nimbalyst-backlog__backlog_get'],
      receipts: [{ tool: 'mcp__nimbalyst-backlog__backlog_claim_if_status', args: claim, isError: false, answer }] });
    expect((await observe({ sessionId: 'other', ownerKey: 'awm-run-00000002' })).receipts).toEqual([]);
    for (const bad of [{ ownerKey: 'awm-run-00000002' }, { sessionId: 'plain' }, { hostBuild: 'old' }, { extra: 1 }]) {
      expect(await observe(bad)).toMatchObject({ complete: false, tools: [], receipts: [] });
    }
    _resetBackendToolRegistry();
  });
});

describe('PrivilegedExtensionHost broker registerMcpTools', () => {
  let host: PrivilegedExtensionHost;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetBackendToolRegistry();
    host = new PrivilegedExtensionHost();
  });

  afterEach(() => {
    _resetBackendToolRegistry();
  });

  it('granted registerMcpTools fans tools into the registry keyed by the module workspace', async () => {
    grantMock.mockReturnValue(true);
    const sent: Array<Record<string, unknown>> = [];
    const managed = makeManaged((m) => sent.push(m as Record<string, unknown>));

    const payload = {
      tools: [
        {
          name: 'search_project_knowledge',
          description: 'hybrid search',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          voiceAgent: true,
        },
        { name: 'status', description: 'index status' },
      ],
    };

    await drive(host, managed, payload);

    // Tools landed in the registry for the module's workspace, namespaced.
    const tools = getBackendTools('/ws');
    expect(tools.map((t) => t.name).sort()).toEqual([
      'memory.search_project_knowledge',
      'memory.status',
    ]);
    expect(getVoiceEnabledBackendTools('/ws').map((t) => t.method)).toEqual([
      'search_project_knowledge',
    ]);

    // The gate queried the HOST-authoritative permission for this method.
    expect(grantMock).toHaveBeenCalledWith(
      'com.nimbalyst.memory',
      'memory-engine',
      'mcp-server-register',
      '/ws',
    );

    // The host replied with the registered (namespaced) names.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: 'broker-response',
      requestId: 'req-1',
      result: { registered: ['memory.search_project_knowledge', 'memory.status'] },
    });
  });

  it('denied grant registers nothing and replies broker-error (defense-in-depth gate)', async () => {
    grantMock.mockReturnValue(false);
    const sent: Array<Record<string, unknown>> = [];
    const managed = makeManaged((m) => sent.push(m as Record<string, unknown>));

    await drive(host, managed, { tools: [{ name: 'search' }] });

    expect(getBackendTools('/ws')).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].kind).toBe('broker-error');
    const error = sent[0].error as { name?: string; message?: string };
    expect(error.name).toBe('CapabilityDeniedError');
    expect(error.message).toContain('mcp-server-register');
  });
});

describe('PrivilegedExtensionHost broker sessions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scopes every sessions op to the runtime\'s own extension and workspace, behind ai-sessions', async () => {
    const host = new PrivilegedExtensionHost();
    const sent: Array<Record<string, unknown>> = [];
    const managed = makeManaged((m) => sent.push(m as Record<string, unknown>));
    const forged = { op: 'create', args: { ownerKey: 'ada', extensionId: 'com.other' }, extensionId: 'com.other', workspacePath: '/elsewhere' };

    grantMock.mockReturnValue(false);
    await drive(host, managed, forged, 'sessions');
    expect(dispatchExtensionSessionsOp).not.toHaveBeenCalled();
    expect(sent[0].kind).toBe('broker-error');
    expect(grantMock).toHaveBeenCalledWith('com.nimbalyst.memory', 'memory-engine', 'ai-sessions', '/ws');

    grantMock.mockReturnValue(true);
    await drive(host, managed, forged, 'sessions');
    expect(dispatchExtensionSessionsOp).toHaveBeenCalledWith(
      { extensionId: 'com.nimbalyst.memory', workspacePath: '/ws' },
      'create',
      forged.args
    );
    expect(sent[1]).toMatchObject({ kind: 'broker-response', result: { result: { sessionId: 's-1' } } });
  });

  it('delivers owned-session settles only to running modules of the owning extension holding ai-sessions', () => {
    const host = new PrivilegedExtensionHost();
    const sink = vi.mocked(setOwnedSessionEventSink).mock.calls.at(-1)![0]!;
    const modules = (host as unknown as { modules: Map<string, unknown> }).modules;
    const inbox: Record<string, unknown[]> = { owner: [], activating: [], noGrant: [], other: [], otherWs: [], crashed: [] };
    const add = (name: string, extensionId: string, workspacePath: string, granted: string[], status = 'running') => {
      const m = makeManaged((msg) => inbox[name].push(msg)) as any;
      m.args = { ...m.args, extensionId, workspacePath, module: { id: name } };
      m.grantedPermissions = granted;
      m.state = { status };
      modules.set(name, m);
    };
    expect(sink.hasListeners()).toBe(false);
    add('owner', 'com.example.owner', '/ws', ['ai-sessions']);
    add('noGrant', 'com.example.owner', '/ws', []);
    add('other', 'com.other', '/ws', ['ai-sessions']);
    add('otherWs', 'com.example.owner', '/ws2', ['ai-sessions']);
    // Still inside activate(): it may already have subscribed and started a session.
    add('activating', 'com.example.owner', '/ws', ['ai-sessions'], 'starting');
    add('crashed', 'com.example.owner', '/ws', ['ai-sessions'], 'crashed');
    expect(sink.hasListeners()).toBe(true);

    const event = { sessionId: 's', ownerKey: 'ada', outcome: 'completed' } as any;
    sink.emit('com.example.owner', '/ws', event);
    expect(inbox.owner).toEqual([{ kind: 'broker-event', event: 'sessions:settled', payload: event }]);
    expect(inbox.activating).toEqual(inbox.owner);
    expect([inbox.noGrant, inbox.other, inbox.otherWs, inbox.crashed]).toEqual([[], [], [], []]);
  });
});

describe('PrivilegedExtensionHost broker panels', () => {
  beforeEach(() => vi.clearAllMocks());

  it('needs no grant, scopes the badge to the runtime context, and still gates unknown methods', async () => {
    const host = new PrivilegedExtensionHost();
    const sent: Array<Record<string, unknown>> = [];
    const managed = makeManaged((m) => sent.push(m as Record<string, unknown>));
    grantMock.mockReturnValue(false);

    await drive(host, managed, { panelId: 'desk', value: 2, tone: 'warning', extensionId: 'com.other' }, 'panels');
    expect(grantMock).not.toHaveBeenCalled();
    expect(setBackendPanelGutterBadge).toHaveBeenCalledWith(ctx, 'desk', 2, 'warning');
    expect(sent[0]).toMatchObject({ kind: 'broker-response', result: {} });

    await drive(host, managed, {}, 'notARealMethod');
    expect(sent[1].kind).toBe('broker-error');
  });

  it('clears a module\'s backend badges when it stops or crashes', () => {
    const host = new PrivilegedExtensionHost();
    const managed = makeManaged(() => {}) as any;
    (host as any).setState(managed, { status: 'running', startedAt: 0, methods: [] });
    expect(clearBackendPanelGutterBadgesForModule).not.toHaveBeenCalled();
    (host as any).setState(managed, { status: 'crashed', exitCode: 1, crashedAt: 0 });
    expect(clearBackendPanelGutterBadgesForModule).toHaveBeenCalledWith('com.nimbalyst.memory', 'memory-engine', '/ws');
  });
});
