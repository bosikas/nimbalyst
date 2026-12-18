import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PhoneAlerts } from '../PhoneAlerts';

afterEach(() => vi.unstubAllGlobals());

function setup(existing: boolean) {
  const sub = { endpoint: 'fixture', options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer },
    unsubscribe: vi.fn(async () => true) };
  const pushManager = {
    getSubscription: vi.fn(async () => existing ? sub : null),
    subscribe: vi.fn(async () => { existing = true; return sub; }),
  };
  const permission = vi.fn(async () => 'granted');
  vi.stubGlobal('PushManager', Object);
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: permission });
  vi.stubGlobal('navigator', { serviceWorker: { register: vi.fn(), ready: Promise.resolve({ pushManager }) } });
  const updates: unknown[] = [];
  const request = vi.fn(async (_: string, init?: RequestInit) => {
    if (init?.body) updates.push(JSON.parse(String(init.body)));
    return Response.json({ publicKey: 'AQID' });
  });
  render(<PhoneAlerts request={request} />);
  return { button: screen.getByRole('button'), updates, permission, pushManager, sub };
}

it('restores a Chrome subscription missing on the host without asking for permission again', async () => {
  const { button, updates, permission, pushManager } = setup(true);
  await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
  expect(updates).toEqual([expect.objectContaining({ enabled: true, confirm: false })]);
  expect(permission).not.toHaveBeenCalled();
  expect(pushManager.subscribe).not.toHaveBeenCalled();
});

it('waits for opt in, requests delivery confirmation and lets the phone unsubscribe', async () => {
  const { button, updates, sub } = setup(false);
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  expect(updates).toHaveLength(0);
  fireEvent.click(button);
  await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
  expect(updates[0]).toMatchObject({ enabled: true, confirm: true });
  fireEvent.click(button);
  await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('false'));
  expect(updates[1]).toMatchObject({ enabled: false });
  expect(sub.unsubscribe).toHaveBeenCalledOnce();
});
