import { useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { ResizableLeftColumn } from '../AgenticCoding/ResizablePanel';
import { SessionHistory } from '../AgenticCoding/SessionHistory';
import { SessionExtensionShortcuts } from './SessionExtensionShortcuts';
import { WIDE_WINDOW_MIN_WIDTH } from './sessionSidebarVisibility';
import {
  sessionHistoryWidthAtom,
  setSessionHistoryWidthAtom,
} from '../../store';

export function useIsWideWindow(minWidth = WIDE_WINDOW_MIN_WIDTH): boolean {
  const [wide, setWide] = useState(() => window.innerWidth >= minWidth);
  useEffect(() => {
    const update = () => setWide(window.innerWidth >= minWidth);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [minWidth]);
  return wide;
}

/**
 * The single session list of a workspace window. It stays mounted while
 * hidden so scroll position and search survive view switches.
 */
export function SessionSidebarColumn({ visible }: { visible: boolean }) {
  const width = useAtomValue(sessionHistoryWidthAtom);
  const setWidth = useSetAtom(setSessionHistoryWidthAtom);
  return (
    <ResizableLeftColumn
      className="session-sidebar-column"
      width={width}
      minWidth={200}
      maxWidth={500}
      onWidthChange={setWidth}
      hidden={!visible}
    >
      <SessionHistory />
      <SessionExtensionShortcuts />
    </ResizableLeftColumn>
  );
}
