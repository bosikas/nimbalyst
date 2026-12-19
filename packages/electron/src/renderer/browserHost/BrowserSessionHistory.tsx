import React, { useLayoutEffect, useMemo } from 'react';
import type { SessionCreationValues } from '../components/AgenticCoding/SessionPolicyControls';
import { Provider } from 'jotai';
import { store } from '@nimbalyst/runtime/store';
import { SessionHistory } from '../components/AgenticCoding/SessionHistory';
import { persistSessionHistoryLayoutAtom } from '../store/atoms/agentMode';

interface Props {
  openSession: (id: string) => void;
  refresh: () => void;
  createSession: (policy?: Partial<SessionCreationValues>) => void;
  customOptions?: Partial<SessionCreationValues>;
}

export default function BrowserSessionHistory({ openSession, refresh, createSession, customOptions }: Props) {
  useLayoutEffect(() => {
    store.set(persistSessionHistoryLayoutAtom, false);
  }, []);

  const browser = useMemo(() => ({ openSession, refresh, createSession, customOptions }),
    [openSession, refresh, createSession, customOptions]);

  return <Provider store={store}>
    <SessionHistory browser={browser} />
  </Provider>;
}
