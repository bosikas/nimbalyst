// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { ContentMode } from '../../../types/WindowModeTypes';
import { shouldShowSessionSidebar } from '../sessionSidebarVisibility';

const show = (activeMode: ContentMode, options: Partial<{ collapsed: boolean; fullscreenPanelActive: boolean; wideWindow: boolean }> = {}) =>
  shouldShowSessionSidebar({
    collapsed: false,
    fullscreenPanelActive: false,
    wideWindow: false,
    activeMode,
    ...options,
  });

describe('shouldShowSessionSidebar', () => {
  it('keeps the list in the agent view at any width', () => {
    expect(show('agent')).toBe(true);
    expect(show('agent', { wideWindow: true })).toBe(true);
  });

  it('keeps the list beside other views and fullscreen extensions only on a wide window', () => {
    for (const mode of ['files', 'tracker', 'collab', 'org', 'pr-review'] as ContentMode[]) {
      expect(show(mode)).toBe(false);
      expect(show(mode, { wideWindow: true })).toBe(true);
    }
    expect(show('agent', { fullscreenPanelActive: true })).toBe(false);
    expect(show('agent', { fullscreenPanelActive: true, wideWindow: true })).toBe(true);
    expect(show('settings', { fullscreenPanelActive: true, wideWindow: true })).toBe(true);
  });

  it('gives settings the full window', () => {
    expect(show('settings', { wideWindow: true })).toBe(false);
  });

  it('hides the list everywhere once the user collapses it', () => {
    expect(show('agent', { collapsed: true })).toBe(false);
    expect(show('files', { collapsed: true, wideWindow: true })).toBe(false);
    expect(show('files', { collapsed: true, wideWindow: true, fullscreenPanelActive: true })).toBe(false);
  });
});
