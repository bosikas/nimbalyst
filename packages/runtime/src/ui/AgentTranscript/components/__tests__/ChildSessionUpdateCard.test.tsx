// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChildSessionUpdateCard } from '../ChildSessionUpdateCard';
import { parseChildSessionUpdate } from '../../utils/parseChildSessionUpdate';

afterEach(cleanup);

describe('child report disclosure', () => {
  it('keeps the session link visible while a completed report is folded', () => {
    const display = parseChildSessionUpdate('[Child Session Update]\nSession: "PR review" (child)\nStatus: idle\nEvent: session:completed\nLast response: I reviewed the branch.')!;
    const onOpenSession = vi.fn();
    render(<ChildSessionUpdateCard display={display} compact onOpenSession={onOpenSession} />);
    const toggle = screen.getByRole('button', { name: /Show update/ });
    expect(screen.queryByText(/I reviewed/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'PR review' }));
    expect(onOpenSession).toHaveBeenCalledWith('child');
    fireEvent.click(toggle);
    expect(screen.getByText(/I reviewed/).textContent).toContain('Last response');
    fireEvent.click(toggle);
    expect(screen.queryByText(/I reviewed/)).toBeNull();
  });

  it.each(['ACTION REQUIRED: answer', 'Error: review failed'])('keeps %s visible even on a completion event', note => {
    const display = parseChildSessionUpdate('[Child Session Update]\nSession: "PR review" (child)\nStatus: idle\nEvent: session:completed\nFiles modified:\n- README.md\n\n' + note)!;
    render(<ChildSessionUpdateCard display={display} compact />);
    expect(screen.getByText(note, { exact: false }).textContent).toContain(note);
    expect(screen.queryByRole('button', { name: /Show update/ })).toBeNull();
  });

  it('keeps questions visible and only mounts exact file links when opened', () => {
    const paths = ['C:\\Users\\Jane Doe\\текст.md', 'packages\\.claude\\settings.json', 'LICENSE'];
    const text = '[Child Session Update]\nSession: "Worker" (child)\nStatus: waiting_for_input\nEvent: session:waiting\nRecent messages:\n- Assistant: Done\nFiles modified:\n'
      + paths.map(path => '- ' + path).join('\n') + '\n\nACTION REQUIRED: answer\n  promptId: abc';
    const display = parseChildSessionUpdate(text)!;
    const onOpenFile = vi.fn();
    const onOpenSession = vi.fn();
    render(<ChildSessionUpdateCard display={display} compact onOpenFile={onOpenFile} onOpenSession={onOpenSession} />);
    expect(screen.queryByText(paths[0])).toBeNull();
    expect(screen.getByText(/ACTION REQUIRED/).textContent).toContain('\n');
    fireEvent.click(screen.getByRole('button', { name: 'Worker' }));
    expect(onOpenSession).toHaveBeenCalledWith('child');
    const toggle = screen.getByRole('button', { name: /Files modified/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    paths.forEach(path => {
      const link = screen.getByRole('link', { name: path });
      expect(link.getAttribute('data-transcript-file-path')).toBe(path);
      expect(link.getAttribute('href')).toBe('#');
      fireEvent.click(link);
      expect(onOpenFile).toHaveBeenLastCalledWith(path);
    });
    fireEvent.click(toggle);
    expect(screen.queryByText(paths[0])).toBeNull();
    expect(screen.getByText(/ACTION REQUIRED/).textContent).toContain('promptId: abc');
  });
});
