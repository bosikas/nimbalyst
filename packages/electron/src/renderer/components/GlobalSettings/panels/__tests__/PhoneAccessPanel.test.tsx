// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PhoneAccessPanel } from '../PhoneAccessPanel';

vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,abc' } }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('offers a specific phone for sign-in and lets the owner revoke it', async () => {
  const phone = { name: 'My Android', id: 'node-1', owner: 42 };
  const invoke = vi.fn(async (_channel, action) => ({
    state: 'on', workspace: 'Aifredas', configured: true, phones: [phone],
    trustedPhone: action?.trust === phone.id ? phone : undefined,
  }));
  vi.stubGlobal('electronAPI', { invoke });
  render(<PhoneAccessPanel/>);
  fireEvent.click(await screen.findByText('Trust My Android'));
  expect(await screen.findByText('Automatic sign-in on My Android')).toBeTruthy();
  fireEvent.click(screen.getByText('Require token again'));
  expect(await screen.findByText('Trust My Android')).toBeTruthy();
  expect(invoke.mock.calls.map(call => call[1])).toEqual(['status', { trust: phone.id }, 'forget']);
});
it('signs in, enables, opens the native token dialog and turns off private access', async () => {
  const invoke = vi.fn(async (_channel, action) => {
    const on = action === 'enable' || action === 'token';
    return { workspace: 'Aifredas', configured: on,
      state: action === 'status' ? 'signedOut' : on ? 'on' : 'off',
      origin: on ? 'https://work.example.ts.net' : undefined };
  });
  vi.stubGlobal('electronAPI', { invoke });
  render(<PhoneAccessPanel/>);
  const click = async (label: string) => {
    const button = await screen.findByRole('button', { name: label });
    await act(async () => { fireEvent.click(button); });
  };
  await click('Sign in to Tailscale');
  await click('Turn on phone access');
  expect(await screen.findByText('https://work.example.ts.net')).toBeTruthy();
  expect(await screen.findByRole('img')).toBeTruthy();
  await click('Show token');
  await click('Turn off access');
  await screen.findByRole('button', { name: 'Turn on phone access' });
  expect(screen.queryByRole('img')).toBeNull();
  expect(invoke.mock.calls.map(call => call[1])).toEqual(['status', 'login', 'enable', 'token', 'disable']);
});

it('keeps revocation available if a configured phone has lost its tailnet', async () => {
  vi.stubGlobal('electronAPI', { invoke: async () => ({ state: 'blocked', workspace: 'Test', configured: true }) });
  render(<PhoneAccessPanel/>);
  expect(await screen.findByRole('button', { name: 'Turn off access' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show token' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Turn on phone access' })).toBeNull();
});
