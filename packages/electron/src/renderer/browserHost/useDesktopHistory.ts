import { useLayoutEffect, useState } from 'react';
import type { DraftProfile } from './DesktopSessionDraft';

export interface DesktopPage {
  view: string;
  session?: string;
  draft?: DraftProfile | null;
  item?: string;
  file?: string | null;
}

interface Entry extends DesktopPage {
  scope: string;
  depth: number;
}

// A fresh scope on each connection keeps Back from replaying a previous
// workspace's links. Extension anchors own the URL and create their own entries.
export function useDesktopHistory(enabled: boolean, scope: string, page: DesktopPage, restore: (page: DesktopPage) => void) {
  const [depth, setDepth] = useState(0);
  const { view, session, draft, file, item } = page;

  useLayoutEffect(() => {
    if (!enabled) return;
    const previous: Entry | undefined = history.state?.desktopPage;
    const sameScope = previous?.scope === scope;
    const changed = sameScope && (previous.view !== view || previous.file !== file || previous.item !== item ||
      (view === 'sessions' && (previous.draft !== draft || (!!previous.session && previous.session !== session))));
    const next = changed ? previous.depth + 1 : sameScope ? previous.depth : depth;
    // Keep only the profile in history. Draft contents stay in this connection's workspace.
    const state = { ...history.state, desktopPage: { scope, depth: next, view, session, draft, file, item } };
    if (changed) history.pushState(state, '');
    else history.replaceState(state, '');
    setDepth(next);
  }, [enabled, scope, view, session, draft, file, item, depth]);

  useLayoutEffect(() => {
    if (!enabled) return;
    function pop(event: PopStateEvent) {
      const entry: Entry | undefined = event.state?.desktopPage;
      if (entry?.scope === scope) {
        setDepth(entry.depth);
        restore(entry);
      } else if (!event.state && location.hash) {
        // A newly followed panel anchor has no state yet. Stamp it after
        // openPanel has selected the destination in this same transition.
        setDepth(value => value + 1);
      }
    }
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [enabled, scope, restore]);

  return depth > 0;
}
