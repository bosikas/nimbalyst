import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { StartupPromptPreview } from '@nimbalyst/runtime/ai/startupPromptSections';

vi.mock('../../../store/atoms/sessions', async () => {
  const { atom } = await import('jotai');
  const captured = atom({ systemPromptAddition: 'Previously captured instructions.', userMessageAddition: 'Selected document context.', timestamp: 1, messageIndex: 0 });
  return { activeSessionIdAtom: atom('session-1'), sessionPromptAdditionsAtom: () => captured };
});
vi.mock('../panels/ProjectPermissionsPanel', () => ({ ProjectPermissionsPanel: () => null }));
vi.mock('@nimbalyst/runtime/ui/icons/MaterialSymbol', () => ({ MaterialSymbol: () => null }));

import { AgentSetupPanel } from '../AgentSetupPanel';

afterEach(cleanup);

function codexBaseApi(initial: { sourcePath?: string; text?: string; error?: string } = {}) {
  let base = initial;
  return {
    getCodexBase: vi.fn(async () => base),
    updateCodexBase: vi.fn(async (text: string | null) => { base = text === null ? {} : { sourcePath: '/guidance/codex-base-2.md', text }; return base; }),
    selectCodexBaseSource: vi.fn(async (filePath: string) => { base = { sourcePath: filePath, text: 'Picked base.' }; return base; }),
  };
}

function startupFor(provider: string, enabled = true): StartupPromptPreview {
  const sections: StartupPromptPreview['sections'] = [
    { id: 'identity', label: 'Editor identity', chars: 20, text: `${provider} identity text`, source: 'app', enabled: true, guidanceId: 'identity' },
    { id: 'git-commits', label: 'Git commit guidance', chars: enabled ? 30 : 0, text: 'Commit text', source: 'app', enabled, guidanceId: 'git-commits', disabledBySettings: !enabled },
    { id: 'frame-1', label: 'Addendum frame (fixed)', chars: 5, text: '</a>', source: 'app', enabled: true },
    { id: 'provider-claude-md', label: 'CLAUDE.md and rules files', chars: 0, text: 'Loaded by Claude Code.', source: 'provider', enabled: true },
  ];
  return { provider, sections, totalChars: sections.reduce((sum, section) => sum + section.chars, 0), notes: ['Voice mode is not included.'] };
}

function setup(startupPreview = vi.fn(async (_workspace: string, provider: string, _options?: { inWorktree?: boolean }) => startupFor(provider))) {
  const invoke = vi.fn(async (channel: string) => channel === 'mcp-config:get-tool-budget' ? {
    eagerEstTokens: 0,
    groups: [{ configKey: 'nimbalyst-trackers', displayName: 'Trackers', source: 'first-party', loadPolicy: 'deferred', toolCount: 1, estTokens: 10, schemaBytes: 40, enabled: true, lockedOn: false, inclusionReason: 'Workspace tools', tools: [{ name: 'tracker_read', description: 'Read an item.', inputSchema: { type: 'object', properties: { key: { type: 'string' } } } }] }],
  } : undefined);
  const codexBase = codexBaseApi();
  const openFileDialog = vi.fn(async () => ({ canceled: false, filePaths: ['/prompts/base.md'] }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    invoke, openFileDialog,
    agentGuidance: { getCatalog: vi.fn(async () => []), startupPreview, update: vi.fn(async () => []), setClaudeMdEnabled: vi.fn(async (value: boolean) => value), ...codexBase },
  } });
  return { invoke, startupPreview, codexBase, openFileDialog };
}

it('lists every startup section with size, state and total for the selected provider', async () => {
  const { startupPreview } = setup();
  const view = render(<Provider store={createStore()}><AgentSetupPanel workspacePath="/workspace" /></Provider>);
  fireEvent.click(view.getByRole('tab', { name: 'Effective setup' }));
  expect((await view.findByLabelText('Startup prompt total')).textContent).toBe('Total sent by Nimbalyst: 55 chars in 3 sections');
  expect(startupPreview).toHaveBeenLastCalledWith('/workspace', 'openai-codex', { inWorktree: true });
  expect(view.getByLabelText('Editor identity text').textContent).toBe('openai-codex identity text');
  expect(view.getByLabelText('CLAUDE.md and rules files size').textContent).toBe('not counted');
  // The fixed frame has no switch; Settings-controlled and CLAUDE.md rows do.
  expect(view.queryByRole('checkbox', { name: 'Include Addendum frame (fixed)' })).toBeNull();
  expect(view.getByText('Previously captured instructions.').textContent).toBe('Previously captured instructions.');
  fireEvent.change(view.getByRole('combobox', { name: 'Guidance preview provider' }), { target: { value: 'claude-code' } });
  await waitFor(() => expect(view.getByLabelText('Editor identity text').textContent).toBe('claude-code identity text'));
  fireEvent.click(view.getByRole('checkbox', { name: 'Session runs in a worktree' }));
  await waitFor(() => expect(startupPreview).toHaveBeenLastCalledWith('/workspace', 'claude-code', { inWorktree: false }));
});

it('saves a section switch app-wide and shows the rebuilt prompt', async () => {
  let gitOn = true;
  const startupPreview = vi.fn(async (_workspace: string, provider: string) => startupFor(provider, gitOn));
  setup(startupPreview);
  const api = (window as any).electronAPI.agentGuidance;
  api.update.mockImplementation(async (settings: Record<string, boolean>) => { gitOn = settings['git-commits'] !== false; return []; });
  const view = render(<Provider store={createStore()}><AgentSetupPanel workspacePath="/workspace" /></Provider>);
  fireEvent.click(view.getByRole('tab', { name: 'Effective setup' }));
  const toggle = await view.findByRole('checkbox', { name: 'Include Git commit guidance' });
  fireEvent.click(toggle);
  await waitFor(() => expect(view.getByLabelText('Startup prompt total').textContent).toBe('Total sent by Nimbalyst: 25 chars in 2 sections'));
  expect(api.update).toHaveBeenCalledWith({ 'git-commits': false });
  fireEvent.click(view.getByRole('checkbox', { name: 'Include CLAUDE.md and rules files' }));
  await waitFor(() => expect(api.setClaudeMdEnabled).toHaveBeenCalledWith(false));
  api.update.mockRejectedValueOnce(new Error('Disk full'));
  fireEvent.click(await view.findByRole('checkbox', { name: 'Include Git commit guidance' }));
  expect((await view.findByRole('alert')).textContent).toContain('Disk full');
});

it('discards a preview response from a workspace that is no longer selected', async () => {
  let resolveOld!: (value: StartupPromptPreview) => void;
  const startupPreview = vi.fn((_workspace: string, _provider: string) => new Promise<StartupPromptPreview>(resolve => { resolveOld = resolve; }));
  setup(startupPreview as never);
  const store = createStore();
  const view = render(<Provider store={store}><AgentSetupPanel workspacePath="/old" /></Provider>);
  fireEvent.click(view.getByRole('tab', { name: 'Effective setup' }));
  await waitFor(() => expect(startupPreview).toHaveBeenCalledWith('/old', 'openai-codex', { inWorktree: true }));
  startupPreview.mockResolvedValueOnce(startupFor('new-workspace'));
  view.rerender(<Provider store={store}><AgentSetupPanel workspacePath="/new" /></Provider>);
  await waitFor(() => expect(view.getByLabelText('Editor identity text').textContent).toBe('new-workspace identity text'));
  await act(async () => resolveOld(startupFor('old-workspace')));
  expect(view.getByLabelText('Editor identity text').textContent).toBe('new-workspace identity text');
});

it('inspects supplied tool schemas and keeps the saved toggle on a failed update', async () => {
  const { invoke } = setup();
  const view = render(<Provider store={createStore()}><AgentSetupPanel workspacePath="/workspace" /></Provider>);
  fireEvent.click(view.getByRole('tab', { name: 'Tools' }));
  const toggle = await view.findByRole('checkbox');
  expect(invoke).toHaveBeenCalledWith('mcp-config:get-tool-budget', '/workspace', true);
  expect(view.getByLabelText('Schema for tracker_read').textContent).toContain('"key"');
  invoke.mockRejectedValueOnce(new Error('Disk full'));
  fireEvent.click(toggle);
  await view.findByText('Disk full');
  expect((toggle as HTMLInputElement).checked).toBe(true);
});

it('reports an unreadable Codex base source', async () => {
  setup();
  const api = (window as any).electronAPI.agentGuidance;
  api.getCodexBase.mockResolvedValueOnce({ sourcePath: '/prompts/gone.md', error: 'Cannot open guidance source /prompts/gone.md: ENOENT' });
  const view = render(<Provider store={createStore()}><AgentSetupPanel workspacePath="/workspace" /></Provider>);
  expect((await view.findByRole('alert')).textContent).toContain('ENOENT');
});
