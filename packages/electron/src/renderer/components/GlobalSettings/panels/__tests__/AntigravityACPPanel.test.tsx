import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AntigravityACPPanel } from '../AntigravityACPPanel';

const props = {
  apiKeys: {},
  onToggle: vi.fn(),
  onApiKeyChange: vi.fn(),
  onTestConnection: vi.fn(async () => {}),
};

it('offers a setup check with Google sign-in and no configured key', () => {
  const { rerender } = render(<AntigravityACPPanel {...props} config={{ enabled: true, testStatus: 'idle' }} />);
  expect(screen.getByText('agy acp --login')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Check setup' }));
  expect(props.onTestConnection).toHaveBeenCalledOnce();

  const remediation = 'Google Antigravity CLI is not signed in. Run agy acp --login.';
  rerender(<AntigravityACPPanel {...props} config={{ enabled: true, testStatus: 'error', testMessage: remediation }} />);
  expect(screen.getByRole('status').textContent).toBe(remediation);
});

it('lets the user clear the existing override and return to Google sign-in', () => {
  render(<AntigravityACPPanel {...props} hasSavedApiKey config={{ enabled: true, testStatus: 'idle' }} />);
  fireEvent.click(screen.getByText('Optional Gemini API key override'));
  fireEvent.click(screen.getByRole('button', { name: 'Clear key and use Google sign-in' }));
  expect(props.onApiKeyChange).toHaveBeenCalledWith('antigravity-acp', '');
});
