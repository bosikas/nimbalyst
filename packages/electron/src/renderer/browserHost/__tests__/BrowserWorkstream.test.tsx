import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { FloatingTranscriptActions } from '@nimbalyst/runtime/ui/AgentTranscript/components/FloatingTranscriptActions';
import BrowserWorkstream from '../BrowserWorkstream';

vi.mock('../../components/AgentMode/WorkstreamHeader', () => ({
  WorkstreamHeader: () => null,
}));
vi.mock('../../components/AgentMode/WorkstreamSessionTabs', () => ({
  SessionTabBar: ({ sessions, onSessionSelect, onNewSession, creatingSession }: {
    sessions: string[];
    onSessionSelect: (id: string) => void;
    onNewSession: () => void;
    creatingSession: boolean;
  }) => <>
    {sessions.map((id) => <button key={id} onClick={() => onSessionSelect(id)}>{id}</button>)}
    <button onClick={onNewSession} disabled={creatingSession}>New tab</button>
  </>,
}));
vi.mock('../../store/atoms/sessions', async () => {
  const { atom } = await import('jotai');
  const registry = new Map([['parent', { sessionType: 'workstream' }]]);
  const processing = atom(false);
  const tabs = atom(['first', 'second']);
  return {
    activeSessionIdAtom: atom<string | null>(null),
    sessionRegistryAtom: atom(registry),
    sessionProcessingAtom: () => processing,
    workstreamSessionsAtom: () => tabs,
    updateSessionStoreAtom: atom(null, () => {}),
  };
});

it('opens a workstream container on its first transcript and creates a child under that workstream', async () => {
  const onSelect = vi.fn();
  const onCommand = vi.fn().mockResolvedValue({ sessionId: 'new-child' });
  render(<BrowserWorkstream workstreamId="parent" selected="parent"
    onSelect={onSelect} onCommand={onCommand} renderSession={(id) => <p>Transcript {id}</p>} />);

  expect(screen.getByText('Transcript first').textContent).toBe('Transcript first');
  fireEvent.click(screen.getByRole('button', { name: 'second' }));
  expect(onSelect).toHaveBeenCalledWith('second');

  fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
  expect(onCommand).toHaveBeenCalledWith('sessions:create-child', 'parent');
  await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith('new-child'));
});

it('keeps phase selection in the session toolbar when the transcript is mounted', async () => {
  const change = vi.fn();
  render(<BrowserWorkstream workstreamId="parent" selected="first" onSelect={vi.fn()} onCommand={vi.fn()}
    renderSession={() => <FloatingTranscriptActions prompts={[]} onNavigateToPrompt={vi.fn()}
      phaseColumns={[{ value: 'testing', label: 'Testing', color: 'blue' }]} onSetPhase={change} />} />);
  const button = screen.getByRole('button', { name: 'Set phase' });
  expect(button.closest('[role="toolbar"]')?.getAttribute('aria-label')).toBe('Session controls');
  fireEvent.click(button);
  fireEvent.click(await screen.findByText('Testing'));
  expect(change).toHaveBeenCalledWith('testing');
});
