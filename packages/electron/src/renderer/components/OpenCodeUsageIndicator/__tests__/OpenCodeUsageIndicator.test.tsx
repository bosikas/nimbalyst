import React from 'react';
import { Provider, createStore } from 'jotai';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hiddenGutterItemsAtom } from '../../../store/atoms/appSettings';
import { openCodeUsageAtom, type OpenCodeUsageData } from '../../../store/atoms/openCodeUsageAtoms';
import { OpenCodeUsageIndicator } from '../OpenCodeUsageIndicator';

vi.mock('../../UsageHistory/WeeklyUsageHistory', () => ({ WeeklyUsageHistory: () => null }));

describe('OpenCodeUsageIndicator', () => {
  const invoke = vi.fn();
  const openExternal = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    openExternal.mockReset();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      invoke,
      openExternal,
      on: vi.fn(() => () => undefined),
    };
  });

  it('renders 5-hour rolling ring, opens popover with all 3 Go windows and disables via hiddenGutterItemsAtom', () => {
    const store = createStore();
    const now = Date.now();
    const usage: OpenCodeUsageData = {
      rolling: { utilization: 40, resetsAt: new Date(now + 2.5 * 3600_000).toISOString(), status: 'ok' },
      weekly: { utilization: 25, resetsAt: new Date(now + 3.5 * 86400_000).toISOString(), status: 'ok' },
      monthly: { utilization: 12, resetsAt: new Date(now + 15 * 86400_000).toISOString(), status: 'ok' },
      limitsAvailable: true,
      available: true,
      lastUpdated: now,
      account: { orgName: 'Acme Go', authMethod: 'oauth', consoleUrl: 'https://opencode.ai/console/go' },
    };
    store.set(openCodeUsageAtom, usage);

    render(
      <Provider store={store}>
        <OpenCodeUsageIndicator />
      </Provider>,
    );

    const trigger = screen.getByTestId('opencode-usage-indicator');
    expect(trigger.textContent).toContain('40%');

    fireEvent.click(trigger);

    const popover = screen.getByTestId('opencode-usage-popover');
    expect(popover.textContent).toContain('OpenCode Go Usage');
    expect(popover.textContent).toContain('Acme Go');
    expect(popover.textContent).toContain('5-hour limit');
    expect(popover.textContent).toContain('Weekly limit');
    expect(popover.textContent).toContain('Monthly limit');
    expect(popover.textContent).toContain('Limit ratio:');

    expect(store.get(hiddenGutterItemsAtom)).not.toContain('opencode-usage');
    fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
    expect(store.get(hiddenGutterItemsAtom)).toContain('opencode-usage');
  });

  it('starts OAuth device flow from the popover when authentication is required', async () => {
    const store = createStore();
    store.set(openCodeUsageAtom, {
      rolling: { utilization: 0, resetsAt: null, status: 'ok' },
      weekly: { utilization: 0, resetsAt: null, status: 'ok' },
      monthly: { utilization: 0, resetsAt: null, status: 'ok' },
      limitsAvailable: false,
      available: true,
      authRequired: true,
      error: 'Sign in to OpenCode to view Go usage.',
      lastUpdated: Date.now(),
    });

    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'opencode-auth:start-oauth') {
        return {
          id: 'flow-1',
          verificationUrl: 'https://opencode.ai/console/auth/device?code=CODE-42',
          userCode: 'CODE-42',
          expiresIn: 600,
        };
      }
      if (channel === 'opencode-auth:poll-oauth') {
        return { id: 'flow-1', status: 'pending' };
      }
      return null;
    });

    render(
      <Provider store={store}>
        <OpenCodeUsageIndicator />
      </Provider>,
    );

    const trigger = screen.getByTestId('opencode-usage-indicator');
    expect(trigger.textContent).toContain('--');

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Use OpenCode account' }));
    fireEvent.click(screen.getByTestId('opencode-usage-signin-oauth'));

    await waitFor(() => {
      expect(screen.getByTestId('opencode-device-code').textContent).toBe('CODE-42');
    });
    expect(invoke).toHaveBeenCalledWith('opencode-auth:start-oauth', { openBrowser: true });
  });
});
