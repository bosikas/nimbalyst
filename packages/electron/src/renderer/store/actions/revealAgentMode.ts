import { atom } from 'jotai';
import { getPanelById } from '../../extensions/panels/PanelRegistry';
import { activeExtensionPanelAtom } from '../atoms/extensionPanels';
import { setWindowModeAtom, windowModeAtom } from '../atoms/windowMode';

/**
 * Show the agent view after the user picks a session in the docked session
 * list while another view or a fullscreen extension panel is in front.
 * Does nothing when the agent view is already showing, so a click there keeps
 * any open bottom panel.
 */
export const revealAgentModeActionAtom = atom(null, (get, set) => {
  const panelId = get(activeExtensionPanelAtom);
  const fullscreenPanelOpen = panelId ? getPanelById(panelId)?.placement === 'fullscreen' : false;
  if (get(windowModeAtom) === 'agent' && !fullscreenPanelOpen) return;
  set(setWindowModeAtom, 'agent');
});
