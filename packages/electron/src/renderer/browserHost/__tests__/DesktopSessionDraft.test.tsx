import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AIInputProps } from '../../components/UnifiedAI/AIInput';
import type { SessionCreationValues } from '../../components/AgenticCoding/SessionPolicyControls';
import DesktopWorkspace from '../BrowserDesktop';

const { command, request } = vi.hoisted(() => ({ command: vi.fn(), request: vi.fn() }));
vi.mock('../browserRequest', () => ({
  request, postJson: (body: unknown) => ({ body }),
  useWorkspaceBridge: () => ({ workspaceCommand: command }),
}));
vi.mock('../BrowserExtensions', () => ({ BrowserWorkspaceViews: ({ children }: React.PropsWithChildren) => children }));
vi.mock('../BrowserWorkstream', () => ({ default: () => null }));
vi.mock('../BrowserSessionHistory', () => ({
  default: ({ createSession }: { createSession: (policy?: SessionCreationValues) => void }) =>
    <><button onClick={() => createSession()}>New session</button><button onClick={() => createSession({
      instructionFile: 'review.md', skipDefaultInstructions: true, generateSummary: false, autoArchiveAfterMinutes: 45,
    })}>New custom draft</button></>,
}));
vi.mock('../../hooks/useTheme', () => ({ applyThemeToDOM: vi.fn() }));
vi.mock('../../extensions/panels/panelHostComponents', () => ({ createPanelHostComponents: vi.fn() }));
vi.mock('../../components/UnifiedAI/AIInput', () => ({
  AIInput: React.forwardRef((props: AIInputProps, _ref) => {
    const { value, onChange, onSend, onAttachmentAdd, attachments, desktopComposer } = props;
    return <>
      <textarea value={value} onChange={event => onChange(event.target.value)} onDrop={event => {
        for (const file of event.dataTransfer.files) onAttachmentAdd?.({
          id: file.name, filename: file.name, filepath: '', mimeType: file.type, size: file.size, type: 'image',
          thumbnail: 'data:image/png;base64,YWJj', addedAt: 1,
        });
      }} />
      <button onClick={() => onAttachmentAdd?.({
        id: 'image', filename: 'review.png', filepath: '', mimeType: 'image/png', size: 3, type: 'image',
        thumbnail: 'data:image/png;base64,YWJj', addedAt: 1,
      })}>Attach</button>
      {attachments?.map(image => <span key={image.id}>{image.filename}</span>)}
      {desktopComposer?.controls(0)}
      <button onClick={() => onSend(value)}>Start session</button>
    </>;
  }),
}));

function setup() {
  vi.clearAllMocks();
  request.mockImplementation(async () => Response.json([]));
  command.mockImplementation(async (channel: string) => channel === 'sessions:composer-options'
    ? { grouped: {}, defaultModel: 'openai-codex:gpt-5.5' } : { id: 'new' });
  render(<DesktopWorkspace token="test" info={{ workspaceName: 'Test', workspacePath: '/project', pdfName: null }}
    disconnect={vi.fn()} />);
}

it('sends both images from one drop in the first prompt', async () => {
  setup();
  const create = await screen.findByRole('button', { name: 'New session' });
  expect(screen.queryByRole('button', { name: 'Nimbalyst Development' })).toBeNull();
  fireEvent.click(create);
  fireEvent.click(await screen.findByRole('button', { name: 'Nimbalyst Development' }));
  const prompt = await screen.findByRole('textbox');
  fireEvent.change(prompt, { target: { value: 'Compare both' } });
  const files = ['first.png', 'second.png'].map(name => new File(['abc'], name, { type: 'image/png' }));
  fireEvent.drop(prompt, { dataTransfer: { files } });
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(request).toHaveBeenCalledWith('test', '/sessions/new/prompt', { body: {
    prompt: 'Compare both', images: files.map(({ name }) => ({ filename: name, mimeType: 'image/png', base64: 'YWJj' })),
  } });
});

it('isolates cancelled custom instructions, text, images and settings from both built-in drafts', async () => {
  setup();
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const profile = (name: string) => fireEvent.click(within(screen.getByRole('group', { name: 'Session instructions' }))
    .getByRole('button', { name }));
  const type = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  fireEvent.click(await screen.findByText('New custom draft'));
  await screen.findByRole('textbox');
  type('Private review');
  click('Attach');
  click('Effort · Agent');
  click('Planning');
  click('Cancel');
  click('New session');
  profile('Nimbalyst Development');
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  expect(screen.queryByText('review.png')).toBeNull();
  type('Development only');
  profile('Standard');
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  type('Use workspace defaults');
  click('Start session');
  await waitFor(() => expect(command).toHaveBeenCalledWith('sessions:create', { development: false }));
  expect(request).toHaveBeenCalledWith('test', '/sessions/new/prompt', { body: { prompt: 'Use workspace defaults' } });
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  click('New session');
  profile('Nimbalyst Development');
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Development only');
  profile('Custom');
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Private review');
  expect(screen.getByText('review.png').textContent).toBe('review.png');
  click('Start session');
  await waitFor(() => expect(command).toHaveBeenCalledWith('sessions:create', {
    development: false, mode: 'planning', instructionFile: 'review.md', skipDefaultInstructions: true,
    generateSummary: false, autoArchiveAfterMinutes: 45,
  }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  click('New session');
  profile('Nimbalyst Development');
  click('Start session');
  await waitFor(() => expect(command).toHaveBeenCalledWith('sessions:create', { development: true }));
  expect(request).toHaveBeenCalledWith('test', '/sessions/new/prompt', { body: { prompt: 'Development only' } });
});
