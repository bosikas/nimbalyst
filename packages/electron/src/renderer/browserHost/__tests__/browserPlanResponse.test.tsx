import React from 'react';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import { interactiveWidgetHostAtom } from '@nimbalyst/runtime/store/atoms/interactiveWidgetHost';
import { SessionTranscript } from '../../components/UnifiedAI/SessionTranscript';
import { DialogProvider } from '../../contexts/DialogContext';
import {
  respondToPromptAtom, sessionHasPendingInteractivePromptAtom, sessionModeAtom, sessionStoreAtom,
} from '../../store/atoms/sessions';
import { useWorkspaceBridge } from '../browserRequest';

vi.mock('../../components/UnifiedAI/SessionAIInput', () => ({ SessionAIInput: () => null }));
vi.mock('@nimbalyst/runtime/ui/AgentTranscript/components/AgentTranscriptPanel', () => ({ AgentTranscriptPanel: () => null }));

const sessionId = 'plan-session';
const promptId = 'plan-request';
const workspacePath = '/workspace';
const pending = sessionHasPendingInteractivePromptAtom(sessionId);
const originalAPI = window.electronAPI;
afterEach(() => {
  cleanup();
  window.electronAPI = originalAPI;
  store.set(sessionStoreAtom(sessionId), null);
  store.set(pending, false);
});

it.each([{ approved: true }, { approved: false, feedback: 'Keep the migration reversible.\nAdd tests.' }])(
  'submits the transcript plan decision once and refreshes pending prompts (approved=$approved)', async response => {
    store.set(sessionStoreAtom(sessionId), {
      id: sessionId, workspacePath, provider: 'claude-code', mode: 'planning', createdAt: 1, updatedAt: 1,
      messages: [{
        id: 1, sequence: 1, type: 'tool_call', subagentId: null, createdAt: new Date(1),
        toolCall: {
          toolName: 'ExitPlanMode', toolDisplayName: 'ExitPlanMode', providerToolCallId: promptId,
          status: 'running', arguments: {}, description: null, targetFilePath: null, mcpServer: null, mcpTool: null, progress: [],
        },
      }],
    });
    const request = vi.fn(async (_path: string, _init?: RequestInit) => {
      // The completed transcript has arrived by the time the command returns.
      store.set(sessionStoreAtom(sessionId), current => current && { ...current, messages: current.messages.map(row => ({
        ...row, toolCall: { ...row.toolCall!, status: 'completed', result: response.approved ? 'Approved' : 'Continue planning' },
      })) });
      return Response.json({ result: { success: true, providerResolved: true } });
    });
    renderHook(() => useWorkspaceBridge(request, vi.fn()));
    render(<Provider store={store}><DialogProvider>
      <SessionTranscript sessionId={sessionId} workspacePath={workspacePath} mode="agent" browserSession={{
        submit: vi.fn(), interrupt: vi.fn(), prepareImageAttachment: vi.fn(), sendQueuedPromptNow: vi.fn(), error: '',
      }} />
    </DialogProvider></Provider>);
    const host = store.get(interactiveWidgetHostAtom(sessionId))!;
    expect(store.get(pending)).toBe(true);
    const invoke = vi.spyOn(window.electronAPI, 'invoke');
    await act(async () => {
      if (response.approved) await host.exitPlanModeApprove(promptId);
      else await host.exitPlanModeDeny(promptId, response.feedback);
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    const [path, init] = request.mock.calls[0];
    expect(path).toBe('/session-history/command');
    expect(JSON.parse(String(init?.body))).toEqual({
      channel: 'messages:respond-to-prompt',
      args: [{ sessionId, promptId, promptType: 'exit_plan_mode_request', respondedBy: 'desktop', response }],
    });
    expect(store.get(pending)).toBe(false);
    expect(store.get(sessionModeAtom(sessionId))).toBe(response.approved ? 'agent' : 'planning');
  },
);

it('keeps native provider delivery after a persistence-only reply', async () => {
  const invoke = vi.fn().mockResolvedValue({ success: true });
  window.electronAPI = { ...originalAPI, invoke };
  store.set(pending, true);
  const response = { approved: true };
  const prompt = { sessionId, promptId, promptType: 'exit_plan_mode_request' as const, response };
  expect(await store.set(respondToPromptAtom, prompt)).toBe(true);
  expect(invoke.mock.calls).toEqual([
    ['messages:respond-to-prompt', { ...prompt, respondedBy: 'desktop' }],
    ['ai:exitPlanModeConfirmResponse', promptId, sessionId, response],
  ]);
  expect(store.get(pending)).toBe(false);
});
