import type { ContentMode } from '../../types/WindowModeTypes';

/** Window width at which the session list stays beside every view. */
export const WIDE_WINDOW_MIN_WIDTH = 1200;

export interface SessionSidebarVisibility {
  collapsed: boolean;
  activeMode: ContentMode;
  fullscreenPanelActive: boolean;
  wideWindow: boolean;
}

/**
 * The session list shows in the agent view, as before. On a wide window it
 * also stays beside the other views and fullscreen extension panels. Settings
 * keeps the full window. Collapsing the list hides it everywhere.
 */
export function shouldShowSessionSidebar({
  collapsed,
  activeMode,
  fullscreenPanelActive,
  wideWindow,
}: SessionSidebarVisibility): boolean {
  if (collapsed) return false;
  if (activeMode === 'agent' && !fullscreenPanelActive) return true;
  if (!wideWindow) return false;
  return fullscreenPanelActive || activeMode !== 'settings';
}
