// @vitest-environment jsdom
import React, { useState } from 'react';
import { File as NodeFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIInput } from '../AIInput';
import { DEFAULT_DICTATION_SETTINGS } from '../../../../shared/dictation';
import { dictationSettingsAtom } from '../../../store/atoms/dictation';
import { getDictationTarget } from '../../../dictation/dictationTargets';
import { getDictationController } from '../../../dictation/dictationController';

vi.mock('../AIInputControls', () => ({ AIInputControls: () => null }));
vi.mock('../../../help', () => ({ HelpTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(save?: Promise<unknown>, prepareImageAttachment?: React.ComponentProps<typeof AIInput>['prepareImageAttachment'], phoneComposer = false) {
  let resolveClipboard!: (image: { mimeType: string; data: Uint8Array } | null) => void;
  const clipboard = new Promise<{ mimeType: string; data: Uint8Array } | null>(resolve => { resolveClipboard = resolve; });
  const onAttachmentAdd = vi.fn();
  const onSend = vi.fn();
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'attachment:validate') return { valid: true };
    if (channel === 'attachment:save') return save ?? { success: true, attachment: { id: 'pasted' } };
    return {};
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    readWindowsClipboardImage: vi.fn(() => clipboard), invoke,
  } });
  // jsdom's File does not implement arrayBuffer.
  vi.stubGlobal('File', NodeFile);
  function Harness({ sessionId = 'clipboard-test' }: { sessionId?: string }) {
    const [value, setValue] = useState('original');
    return <AIInput value={value} onChange={setValue} onSend={onSend}
      sessionId={sessionId} remoteSession phoneComposer={phoneComposer} onAttachmentAdd={onAttachmentAdd}
      prepareImageAttachment={prepareImageAttachment} />;
  }
  const store = createStore();
  const view = render(<Provider store={store}><Harness /></Provider>);
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  fireEvent.paste(input, { clipboardData: { items: [], files: [], getData: () => '' } });
  return { input, onAttachmentAdd, onSend, invoke, resolveClipboard, unmount: view.unmount,
    switchSession: (id = 'other-session') => view.rerender(<Provider store={store}><Harness sessionId={id} /></Provider>),
  };
}

it('adds an image chosen on a phone through the browser attachment handler', async () => {
  const file = new File(['abc'], 'phone.png', { type: 'image/png' });
  const attachment = { id: 'phone', filename: file.name, filepath: '', mimeType: file.type,
    type: 'image' as const, size: 3, addedAt: 0 };
  const { input, onAttachmentAdd } = setup(undefined, async () => attachment, true);
  const picker = screen.getByLabelText('Choose image');
  const click = vi.spyOn(picker, 'click');
  fireEvent.click(screen.getByRole('button', { name: 'Attach image' }));
  expect(click).toHaveBeenCalledOnce();
  await act(async () => { fireEvent.change(picker, { target: { files: [file] } }); });
  expect(onAttachmentAdd).toHaveBeenCalledWith(attachment);
  expect(input.value).toBe('original @phone.png ');
});

describe('Windows clipboard image paste', () => {
  it.each(['existing', 'draft'])('attaches a browser clipboard image to a %s without desktop IPC', async kind => {
    vi.stubGlobal('crypto', {}); // HTTP hosts outside localhost lack randomUUID.
    const attachment = {
      id: 'browser-image', filename: 'clipboard.png', filepath: '', mimeType: 'image/png',
      type: 'image' as const, size: 3, addedAt: 0,
    };
    const prepareImageAttachment = vi.fn(async () => attachment);
    const { input, onAttachmentAdd, invoke, switchSession } = setup(undefined, prepareImageAttachment);
    if (kind === 'draft') switchSession('');
    const file = new File(['png'], 'clipboard.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.paste(input, { clipboardData: {
        items: [{ type: file.type, getAsFile: () => file }],
        getData: () => '',
      } });
    });
    expect(prepareImageAttachment).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/png' }));
    expect(onAttachmentAdd).toHaveBeenCalledWith(attachment);
    expect(input.value).toMatch(/^original @pasted-image-/);
    expect(invoke.mock.calls.map(([channel]) => channel)).not.toContain('attachment:save');
  });

  it('cancels an image read when the paste is undone before the clipboard responds', async () => {
    const { input, onAttachmentAdd, invoke, resolveClipboard } = setup();
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
    await act(async () => { resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    expect(onAttachmentAdd).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('attachment:save', expect.anything());
    expect(input.value).toBe('original');
  });

  it('preserves edits made while waiting and blocks sending until the image is attached', async () => {
    const { input, onAttachmentAdd, onSend, resolveClipboard } = setup();
    fireEvent.change(input, { target: { value: 'edited while waiting' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    expect(onAttachmentAdd).toHaveBeenCalledTimes(1);
    expect(input.value).toMatch(/^edited while waiting @pasted-image-.*\.png $/);
  });

  it('releases the pending state when the clipboard has no image', async () => {
    const { input, onSend, resolveClipboard } = setup();
    await act(async () => { resolveClipboard(null); });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('original');
  });

  it.each(['switchSession', 'unmount'] as const)('discards the clipboard result after %s', async action => {
    const result = setup();
    result[action]();
    await act(async () => { result.resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    expect(result.onAttachmentAdd).not.toHaveBeenCalled();
    expect(result.invoke).not.toHaveBeenCalledWith('attachment:save', expect.anything());
  });

  it('preserves edits made during attachment storage as well as the clipboard read', async () => {
    let finishSave!: (result: unknown) => void;
    const save = new Promise(resolve => { finishSave = resolve; });
    const { input, resolveClipboard, onAttachmentAdd } = setup(save);
    await act(async () => { resolveClipboard({ mimeType: 'image/png', data: new Uint8Array(8) }); });
    fireEvent.change(input, { target: { value: 'edited during save' } });
    await act(async () => { finishSave({ success: true, attachment: { id: 'pasted' } }); });
    expect(onAttachmentAdd).toHaveBeenCalledTimes(1);
    expect(input.value).toMatch(/^edited during save @pasted-image-.*\.png $/);
  });
});

describe('dictation in the agent input', () => {
  function renderInput(enabled: boolean, phoneComposer = false) {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke: vi.fn(async () => ({})) } });
    const onSend = vi.fn();
    function Harness() {
      const [value, setValue] = useState('fix the bug');
      return <AIInput value={value} onChange={setValue} onSend={onSend} sessionId="dictation-test" phoneComposer={phoneComposer} remoteSession />;
    }
    const store = createStore();
    store.set(dictationSettingsAtom, { ...DEFAULT_DICTATION_SETTINGS, enabled });
    render(<Provider store={store}><Harness /></Provider>);
    return { input: screen.getByRole('textbox') as HTMLTextAreaElement, onSend };
  }

  it('does not register dictation on the phone even when enabled on desktop', () => {
    renderInput(true, true);
    expect(screen.queryByTestId('dictation-button')).toBeNull();
    expect(getDictationTarget('agent-input:dictation-test')).toBeFalsy();
  });

  it('renders no mic button when dictation is disabled in Settings', () => {
    renderInput(false);
    expect(screen.queryByTestId('dictation-button')).toBeNull();
    cleanup();
    renderInput(true);
    expect(screen.getAllByTestId('dictation-button')).toHaveLength(1);
  });

  it('writes partials and finals into the draft at the caret without sending', () => {
    const { input, onSend } = renderInput(true);
    input.focus();
    input.setSelectionRange(7, 7);
    const target = getDictationTarget('agent-input:dictation-test')!;
    act(() => target.showPartial!('log'));
    expect(input.value).toBe('fix the log bug');
    act(() => target.commitFinal('login'));
    expect(input.value).toBe('fix the login bug');
    act(() => target.showPartial!('discard'));
    act(() => target.clearPartial());
    expect(input.value).toBe('fix the login bug');
    expect(onSend).not.toHaveBeenCalled();
    // The committed phrase is one undo step.
    fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
    expect(input.value).toBe('fix the bug');
  });

  it('stops dictation on send and sends the visible text, partial included', () => {
    const { input, onSend } = renderInput(true);
    input.focus();
    input.setSelectionRange(11, 11);
    const controller = getDictationController();
    vi.spyOn(controller, 'isRecording').mockImplementation((key) => key === 'agent-input:dictation-test');
    const stop = vi.spyOn(controller, 'stop').mockImplementation(() => {
      // The real stop(true) clears the pending partial through the target.
      getDictationTarget('agent-input:dictation-test')!.clearPartial();
    });
    const target = getDictationTarget('agent-input:dictation-test')!;
    act(() => target.showPartial!('now'));
    expect(input.value).toBe('fix the bug now');

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(stop).toHaveBeenCalledWith(true);
    expect(onSend).toHaveBeenCalledWith('fix the bug now');
    // Stopping must not strip the partial out of the text that was just sent.
    expect(input.value).toBe('fix the bug now');
    vi.restoreAllMocks();
  });
});
