import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BrowserAntigravitySignIn } from '../BrowserAntigravitySignIn';

afterEach(cleanup);

it('offers Google sign-in and submits the pasted code for the active challenge', async () => {
  const url = 'https://accounts.google.com/o/oauth2/auth?state=test';
  const start = vi.fn(async () => ({ id: 'login-1', url }));
  const finish = vi.fn(async () => undefined);
  const { rerender } = render(<BrowserAntigravitySignIn signedIn={false} start={start} finish={finish} />);
  expect(screen.getByRole('status').textContent).toMatch(/sign in to Google again/);

  fireEvent.click(screen.getByRole('button', { name: 'Sign in to Google' }));
  expect((await screen.findByRole('link', { name: 'Open Google sign-in' })).getAttribute('href')).toBe(url);
  const code = screen.getByLabelText('Google authorization code or callback URL') as HTMLInputElement;
  fireEvent.change(code, { target: { value: 'sample-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'Complete sign-in' }));
  await waitFor(() => expect(finish).toHaveBeenCalledWith('login-1', 'sample-code'));
  expect(code.value).toBe('');
  rerender(<BrowserAntigravitySignIn signedIn start={start} finish={finish} />);
  expect(screen.getByRole('status').textContent).toMatch(/resend your prompt/);
});
