// @vitest-environment node
import { createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import {
  activeExtensionBottomPanelAtom,
  activeExtensionPanelAtom,
} from '../../atoms/extensionPanels';
import { windowModeAtom } from '../../atoms/windowMode';
import { revealAgentModeActionAtom } from '../revealAgentMode';

vi.mock('../../../services/document-model/DocumentModelRegistry', () => ({
  DocumentModelRegistry: { flushAll: () => Promise.resolve() },
}));

vi.mock('../../../extensions/panels/PanelRegistry', () => ({
  getPanelById: (id: string) => ({
    'ext.fullscreen': { id, placement: 'fullscreen' },
    'ext.bottom': { id, placement: 'bottom' },
  })[id],
}));

describe('revealAgentModeActionAtom', () => {
  it('switches another view to the agent view', () => {
    const store = createStore();
    store.set(windowModeAtom, 'files');
    store.set(revealAgentModeActionAtom);
    expect(store.get(windowModeAtom)).toBe('agent');
  });

  it('closes a fullscreen extension panel that covers the agent view', () => {
    const store = createStore();
    store.set(windowModeAtom, 'agent');
    store.set(activeExtensionPanelAtom, 'ext.fullscreen');
    store.set(revealAgentModeActionAtom);
    expect(store.get(windowModeAtom)).toBe('agent');
    expect(store.get(activeExtensionPanelAtom)).toBeNull();
  });

  it('leaves the agent view and its bottom panel alone when already showing', () => {
    const store = createStore();
    store.set(windowModeAtom, 'agent');
    store.set(activeExtensionBottomPanelAtom, 'ext.bottom');
    store.set(revealAgentModeActionAtom);
    expect(store.get(activeExtensionBottomPanelAtom)).toBe('ext.bottom');
  });
});
