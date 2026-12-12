import React from 'react';
import { useSetAtom } from 'jotai';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { usePanelsByPlacement } from '../../extensions/panels/usePanels';
import { activeExtensionPanelAtom } from '../../store/atoms/extensionPanels';

const shortcutIds = [
  'com.marius.awm.awm',
  'com.marius.backlog.aifredas-backlog',
  'com.marius.prreview.pr-review',
];

export function SessionExtensionShortcuts() {
  const panels = usePanelsByPlacement('fullscreen');
  const openPanel = useSetAtom(activeExtensionPanelAtom);
  const shortcuts = shortcutIds.flatMap(id => panels.filter(panel => panel.id === id));
  if (!shortcuts.length) return null;

  return (
    <nav
      aria-label="Session extensions"
      className="session-extension-shortcuts shrink-0 border-t border-[var(--nim-border)] bg-[var(--session-list-bg,var(--nim-bg))] p-2"
    >
      {shortcuts.map(panel => (
        <button
          key={panel.id}
          type="button"
          className="session-extension-shortcut flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-[13px] text-[var(--nim-text-muted)] hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]"
          onClick={() => openPanel(panel.id)}
        >
          <span aria-hidden="true" className="flex"><MaterialSymbol icon={panel.icon} size={18} /></span>
          {panel.title}
        </button>
      ))}
    </nav>
  );
}
