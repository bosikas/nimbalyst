import React from 'react';
import { Provider, createStore } from 'jotai';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hiddenGutterItemsAtom } from '../../../../store/atoms/appSettings';
import { openCodeUsageAtom } from '../../../../store/atoms/openCodeUsageAtoms';
import { OpenCodePanel } from '../OpenCodePanel';

describe('OpenCodePanel', () => {
  const invoke = vi.fn();
  const openExternal = vi.fn();
  const onApiKeyChange = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    openExternal.mockReset();
    onApiKeyChange.mockReset();

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      invoke,
      openExternal,
      on: vi.fn(() => () => undefined),
      openCodeModelCatalogGet: vi.fn(async () => ({
        success: true,
        catalog: {
          models: [],
          source: 'fallback',
          cacheStatus: 'cold',
          refreshedAt: null,
        },
      })),
      openCodeModelCatalogRefresh: vi.fn(async () => ({
        success: true,
        catalog: {
          models: [
            { id: 'opencode:opencode-go/glm-5.4', name: 'GLM-5.4', provider: 'opencode' },
          ],
          source: 'live',
          cacheStatus: 'ready',
          refreshedAt: Date.now(),
        },
      })),
    };
  });

  function renderPanel(store = createStore()) {
    return render(
      <Provider store={store}>
        <OpenCodePanel
          config={{ enabled: true, hiddenModels: [] } as any}
          apiKeys={{}}
          availableModels={[]}
          loading={false}
          onToggle={vi.fn()}
          onApiKeyChange={onApiKeyChange}
          onModelToggle={vi.fn()}
          onSelectAllModels={vi.fn()}
          onTestConnection={vi.fn(async () => undefined)}
          onConfigChange={vi.fn()}
          workspacePath="/tmp/project"
          onModelVisibilityToggle={vi.fn()}
          onSetVisibilityForModels={vi.fn()}
        />
      </Provider>,
    );
  }

  it('starts OAuth device sign-in and shows verification code', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'cli:checkInstallation') return { installed: true, version: '2.5.1' };
      if (channel === 'opencode-config:read') return { success: true, config: null };
      if (channel === 'opencode-auth:check-login') {
        return {
          installed: true,
          version: '2.5.1',
          isLoggedIn: false,
          authMethod: null,
          email: null,
          orgId: null,
          orgName: null,
          server: 'https://opencode.ai/console',
          source: null,
          message: 'Not signed in',
        };
      }
      if (channel === 'opencode-auth:start-oauth') {
        return {
          id: 'device-1',
          verificationUrl: 'https://opencode.ai/console/auth/device?code=GO-777',
          userCode: 'GO-777',
          expiresIn: 600,
        };
      }
      if (channel === 'opencode-auth:poll-oauth') {
        return { id: 'device-1', status: 'pending' };
      }
      return null;
    });

    renderPanel();

    fireEvent.click(await screen.findByTestId('opencode-auth-method-oauth'));
    const loginBtn = await screen.findByTestId('opencode-login-oauth');
    fireEvent.click(loginBtn);

    await waitFor(() => {
      expect(screen.getByTestId('opencode-panel-device-code').textContent).toBe('GO-777');
    });
    expect(invoke).toHaveBeenCalledWith('opencode-auth:start-oauth', { openBrowser: true });
  });

  it('verifies API key sign-in, syncs key to settings, refreshes usage & model catalog, and toggles gutter visibility', async () => {
    const store = createStore();
    store.set(openCodeUsageAtom, null);

    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'cli:checkInstallation') return { installed: true, version: '2.5.1' };
      if (channel === 'opencode-config:read') return { success: true, config: null };
      if (channel === 'opencode-auth:check-login') {
        return {
          installed: true,
          version: '2.5.1',
          isLoggedIn: false,
          authMethod: null,
          email: null,
          orgId: null,
          orgName: null,
          server: 'https://opencode.ai/console',
          source: null,
          message: 'Not signed in',
        };
      }
      if (channel === 'opencode-auth:login-apikey') {
        return {
          success: true,
          hasGoSubscription: true,
          message: 'Connected to OpenCode Go.',
          authStatus: {
            installed: true,
            version: '2.5.1',
            isLoggedIn: true,
            authMethod: 'apikey',
            email: null,
            orgId: null,
            orgName: null,
            server: 'https://opencode.ai/console',
            source: 'auth-json',
            message: 'Signed in with OpenCode Go API key.',
          },
        };
      }
      if (channel === 'opencode-usage:refresh') return null;
      return null;
    });

    renderPanel(store);

    fireEvent.change(await screen.findByTestId('opencode-apikey-input'), { target: { value: 'oc-live-99' } });
    fireEvent.click(screen.getByTestId('opencode-login-apikey'));

    await waitFor(() => {
      expect(onApiKeyChange).toHaveBeenCalledWith('opencode', 'oc-live-99');
    });
    expect(invoke).toHaveBeenCalledWith('opencode-auth:login-apikey', 'oc-live-99');
    expect(invoke).toHaveBeenCalledWith('opencode-usage:refresh');
    expect((window as any).electronAPI.openCodeModelCatalogRefresh).toHaveBeenCalledWith({
      workspacePath: '/tmp/project',
    });

    // Toggle gutter usage indicator off and verify hiddenGutterItemsAtom updates
    const toggle = screen.getByRole('checkbox', { name: 'Show OpenCode Go usage in gutter' });
    expect(store.get(hiddenGutterItemsAtom)).not.toContain('opencode-usage');
    fireEvent.click(toggle);
    expect(store.get(hiddenGutterItemsAtom)).toContain('opencode-usage');
  });
});
