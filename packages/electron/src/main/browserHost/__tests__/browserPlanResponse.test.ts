// @vitest-environment node
import { once } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeProvider } from '@nimbalyst/runtime/ai/server/providers/ClaudeCodeProvider';
import { ProviderFactory } from '@nimbalyst/runtime/ai/server/ProviderFactory';
import { registerInteractivePromptHandlers } from '../../services/ai/ipc/registerInteractivePromptHandlers';
import type { AIServiceContext } from '../../services/ai/ipc/AIServiceContext';
import { clearOpenPrompts, isPromptOpen, openPrompt, resolvePrompt } from '../../services/ai/openPromptRegistry';
import { createBrowserHostHandler, type BrowserHostServices } from '../browserHost';
import { invokeBrowserSessionHistory } from '../browserSessionHistory';

const mocks = vi.hoisted(() => ({
  session: vi.fn(), metadata: vi.fn(), messages: vi.fn(), log: vi.fn(), send: vi.fn(),
}));
vi.mock('electron', async () => ({
  app: (await import('../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mocks.send } }] },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: vi.fn(), safeOn: vi.fn() }));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('../../utils/store', () => ({}));
vi.mock('../../window/WindowManager', () => ({ findWindowByWorkspace: () => ({ isDestroyed: () => false, webContents: {} }) }));
vi.mock('../../mcp/sessionContextInspection', () => ({}));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: {} }));
vi.mock('../../services/WorktreeStore', () => ({}));
vi.mock('../../services/RepositoryManager', () => ({}));
vi.mock('../../services/SyncManager', () => ({ getSyncProvider: () => null }));
vi.mock('../../services/ai/pendingPromptPersistence', () => ({ setSessionPendingPrompt: vi.fn() }));
vi.mock('../../tray/TrayManager', () => ({ TrayManager: { getInstance: () => ({ onPromptResolved: vi.fn() }) } }));
vi.mock('@nimbalyst/runtime/storage/repositories/AISessionsRepository', () => ({
  AISessionsRepository: { get: mocks.session, updateMetadata: mocks.metadata },
}));
vi.mock('@nimbalyst/runtime/storage/repositories/TranscriptMigrationRepository', () => ({
  TranscriptMigrationRepository: { getService: () => ({ getViewMessages: mocks.messages }) },
}));

const workspace = '/workspace';
const sessionId = 'local';
const promptId = 'tool-plan';
const toolCall = { toolName: 'ExitPlanMode', providerToolCallId: promptId, status: 'running' };
const input = { planFilePath: '/workspace/plan.md', plan: 'Proposed change' };
const host = createBrowserHostHandler({ token: 'test-token', workspacePath: workspace, rendererPath: '/renderer' }, {
  invokeSessionHistory: (channel, args) => invokeBrowserSessionHistory(workspace, channel, args, 'claude-code'),
} as BrowserHostServices);

function post(response: unknown, channel = 'messages:respond-to-prompt') {
  const prompt = { sessionId, promptId, promptType: 'exit_plan_mode_request', response, respondedBy: 'mobile' };
  return host(new Request('http://127.0.0.1/api/session-history/command', {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ channel, args: channel === 'messages:respond-to-prompt' ? [prompt] : [promptId, sessionId, response] }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  registerInteractivePromptHandlers({} as AIServiceContext);
  mocks.session.mockResolvedValue({ workspacePath: workspace, provider: 'claude-code' });
  mocks.messages.mockResolvedValue([{ type: 'tool_call', toolCall }]);
});
afterEach(() => {
  clearOpenPrompts(sessionId);
  vi.restoreAllMocks();
});

it.each([{ approved: true }, { approved: false, feedback: 'Keep the migration reversible.\nAdd tests.' }])(
  'settles a waiting Claude turn once from the browser (approved=$approved)', async response => {
    const provider = new ClaudeCodeProvider();
    vi.spyOn(ProviderFactory, 'getProvider').mockReturnValue(provider);
    provider['currentMode'] = 'planning';
    provider['logAgentMessage'] = mocks.log.mockResolvedValue(undefined);
    // Mirror MessageStreamingHandler's prompt lifecycle without starting an SDK process.
    provider.on('exitPlanMode:confirm', ({ sessionId, requestId }) => openPrompt(sessionId, requestId, 'decision'));
    provider.on('exitPlanMode:resolved', ({ sessionId, requestId }) => resolvePrompt(sessionId, requestId));
    const confirmation = once(provider, 'exitPlanMode:confirm');
    const turn = provider['handleExitPlanMode'](sessionId, input, { toolUseID: promptId, signal: new AbortController().signal });
    await confirmation;
    expect(isPromptOpen(sessionId, promptId)).toBe(true);

    expect(await (await post(response)).json()).toEqual({ result: { success: true, providerResolved: true } });
    expect(isPromptOpen(sessionId, promptId)).toBe(false);
    if (response.approved) {
      expect(await turn).toEqual({ behavior: 'allow', updatedInput: input });
      expect(provider['currentMode']).toBe('agent');
      expect(mocks.metadata).toHaveBeenCalledExactlyOnceWith(sessionId, { mode: 'agent' });
    } else {
      expect(await turn).toEqual({ behavior: 'deny', message: expect.stringContaining(response.feedback!) });
      expect(provider['currentMode']).toBe('planning');
      expect(mocks.metadata).not.toHaveBeenCalled();
    }
    expect(mocks.send).toHaveBeenCalledWith('ai:exitPlanModeResolved', { sessionId, approved: response.approved });
    expect(JSON.parse(mocks.log.mock.calls[1][3])).toMatchObject({
      type: 'exit_plan_mode_response', requestId: promptId, respondedBy: 'desktop', ...response,
    });
    expect((await post(response)).status).toBe(400);
    expect(mocks.log).toHaveBeenCalledTimes(2);
  },
);

it('rejects raw IPC, malformed decisions, other workspaces, unrelated prompts and completed plans', async () => {
  const lookup = vi.spyOn(ProviderFactory, 'getProvider').mockReturnValue(null);
  openPrompt(sessionId, promptId, 'decision');
  const approve = { approved: true };
  expect((await post(approve, 'ai:exitPlanModeConfirmResponse')).status).toBe(400);
  for (const invalid of [{ approved: 'true' }, { approved: false, feedback: 1 }, { ...approve, clearContext: true },
    { approved: false, cancelled: true }, { approved: false, deferredTo: { kind: 'session' } }]) {
    expect((await post(invalid)).status).toBe(400);
  }
  expect(mocks.session).not.toHaveBeenCalled();
  mocks.session.mockResolvedValueOnce({ workspacePath: '/elsewhere', provider: 'claude-code' });
  expect((await post(approve)).status).toBe(400);
  mocks.session.mockResolvedValueOnce({ workspacePath: workspace, provider: 'openai-codex' });
  expect((await post(approve)).status).toBe(400);
  expect(mocks.messages).not.toHaveBeenCalled();
  for (const other of [{ toolName: 'ToolPermission' }, { providerToolCallId: 'other' }, { status: 'completed' }, { result: 'cancelled' }]) {
    mocks.messages.mockResolvedValueOnce([{ type: 'tool_call', toolCall: { ...toolCall, ...other } }]);
    expect((await post(approve)).status).toBe(400);
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(mocks.metadata).not.toHaveBeenCalled();
});

it('rechecks the live request if another client answers during transcript lookup', async () => {
  const lookup = vi.spyOn(ProviderFactory, 'getProvider').mockReturnValue(null);
  openPrompt(sessionId, promptId, 'decision');
  mocks.messages.mockImplementationOnce(async () => {
    resolvePrompt(sessionId, promptId);
    openPrompt(sessionId, 'new-plan', 'decision');
    return [{ type: 'tool_call', toolCall }];
  });
  expect((await post({ approved: true })).status).toBe(400);
  expect(lookup).not.toHaveBeenCalled();
  expect(isPromptOpen(sessionId, 'new-plan')).toBe(true);
});

it('does not acknowledge delivery or change mode if the provider disconnected', async () => {
  vi.spyOn(ProviderFactory, 'getProvider').mockReturnValue(null);
  openPrompt(sessionId, promptId, 'decision');
  expect(await (await post({ approved: true })).json()).toEqual({
    result: { success: false, error: 'Provider not found' },
  });
  expect(mocks.metadata).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
