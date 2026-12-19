import React, { useLayoutEffect } from 'react';
import type { BrowserPanelBridge, PanelRequest, RegisterBrowserPanelBridge } from './BrowserPanel';

export async function request(token: string, path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set('authorization', 'Bearer ' + token);
  const response = await fetch('/api' + path, {
    ...init,
    headers,
  });
  if (!response.ok && !(response.status === 304 && headers.has('if-none-match'))) {
    const data = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(data?.error ?? `Linux host request failed (${response.status})`);
  }
  return response;
}

export function postJson(input: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) };
}

// All panel calls share the signed-in workspace request. The host resolves
// the enabled extension and checks tool ownership on every invocation.
export function bindPanelTool(send: PanelRequest, extensionId: string) {
  return async <T = unknown>(toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> => {
    const response = await send(`/extensions/${encodeURIComponent(extensionId)}/tool`, {
      ...postJson({ toolName, args }), signal,
    });
    return (await response.json() as { result: T }).result;
  };
}

export type PanelTool = ReturnType<typeof bindPanelTool>;

const sessionComponentCommands = new Set([
  'action-prompts:list', 'ai:compactSession', 'ai:deleteQueuedPrompt', 'ai:sendQueuedVibePromptNow',
  'claude-code:answer-tool-permission', 'claude-code:answer-question', 'claude-code:cancel-question',
  'mcp-config:get-context-inspection',
  'messages:respond-to-prompt', 'sessions:list-children', 'sessions:update-metadata',
]);

export function useWorkspaceBridge(extensionRequest: (path: string, init?: RequestInit) => Promise<Response>, refreshHistory: () => void) {
  const workspaceCommand = React.useCallback(async (channel: string, ...args: unknown[]) => {
    const { result } = await (await extensionRequest('/session-history/command', postJson({ channel, args }))).json();
    if (result?.success === false) throw new Error(result.error ?? 'Session action failed');
    if (channel === 'sessions:create' || channel === 'sessions:create-child' || channel.startsWith('sessions:update-')) refreshHistory();
    return result;
  }, [extensionRequest, refreshHistory]);
  const activePanelBridge = React.useRef<BrowserPanelBridge | undefined>(undefined);
  const registerPanelBridge = React.useCallback<RegisterBrowserPanelBridge>((panelBridge) => {
    activePanelBridge.current = panelBridge;
    return () => {
      if (activePanelBridge.current === panelBridge) activePanelBridge.current = undefined;
    };
  }, []);
  useLayoutEffect(() => {
    const previous = window.electronAPI;
    const bridge = {
      ...previous,
      async openExternal(url: string) {
        const target = new URL(url);
        if (target.protocol === 'https:' || target.protocol === 'http:') {
          window.open(target.href, '_blank', 'noopener,noreferrer');
        }
      },
      aiGetModels() {
        return bridge.invoke('ai:getModels');
      },
      async invoke(channel: string, ...args: unknown[]) {
        const panelBridge = activePanelBridge.current;
        if (panelBridge && !(panelBridge.sessionAccess && sessionComponentCommands.has(channel))) {
          return panelBridge.invoke(channel, ...args);
        }
        if (channel === 'workspace:get-state') return {};
        if (channel === 'workspace:update-state') return { success: true };
        if (channel === 'claude-code:answer-tool-permission' || (channel === 'messages:respond-to-prompt' &&
            (args[0] as { promptType?: string } | undefined)?.promptType === 'permission_request')) {
          const response = args[0] as {
            sessionId: string; promptId?: string; requestId?: string; response: { decision: string };
          };
          return (await extensionRequest('/sessions/' + encodeURIComponent(response.sessionId) + '/permission',
            postJson({ requestId: response.requestId ?? response.promptId, decision: response.response.decision }))).json();
        }
        if (!channel.startsWith('sessions:') && !sessionComponentCommands.has(channel) &&
            !['worktree:get-batch', 'worktree:update-pinned', 'ai:getModels'].includes(channel)) {
          throw new Error('This desktop action is unavailable in the browser');
        }
        return workspaceCommand(channel, ...args);
      },
    } as typeof window.electronAPI;
    window.electronAPI = bridge;
    return () => { if (window.electronAPI === bridge) window.electronAPI = previous; };
  }, [extensionRequest, workspaceCommand]);
  return { workspaceCommand, registerPanelBridge };
}
