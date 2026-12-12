import { afterEach, describe, expect, it, vi } from 'vitest';
import { store } from '@nimbalyst/runtime/store';
import {
  markSessionsReadAtom, sessionUnreadAtom, sessionProcessingAtom, sessionReplyWindowAtom,
  setActiveSessionAtom, setActiveSessionInWorkstreamAtom,
} from '../sessions';
import { persistSessionHistoryLayoutAtom } from '../workstreamState';

describe('session read state', () => {
  afterEach(() => {
    store.set(setActiveSessionAtom, null);
    store.set(persistSessionHistoryLayoutAtom, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('captures unread replies on a tab return before the selection marks them read, once', () => {
    vi.stubGlobal('window', {});
    store.set(persistSessionHistoryLayoutAtom, false);
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    const id = 'reply-return';
    store.set(sessionUnreadAtom(id), true);
    store.set(setActiveSessionAtom, id);
    expect(store.get(sessionReplyWindowAtom(id))).toBeNull();
    store.set(setActiveSessionAtom, 'other');
    store.set(sessionUnreadAtom(id), true);
    now.mockReturnValue(200);
    store.set(setActiveSessionInWorkstreamAtom, { workstreamId: 'reply-root', sessionId: id });
    expect(store.get(sessionUnreadAtom(id))).toBe(false);
    expect(store.get(sessionReplyWindowAtom(id))).toEqual({ leftAt: 100, returnedAt: 200 });
    store.set(setActiveSessionAtom, 'other');
    expect(store.get(sessionReplyWindowAtom(id))).toBeNull();
    store.set(setActiveSessionAtom, id);
    expect(store.get(sessionReplyWindowAtom(id))).toBeNull();
  });

  it('does not treat refocusing the same tab as a return from another session', () => {
    vi.stubGlobal('window', {});
    const id = 'reply-focused';
    store.set(setActiveSessionAtom, id);
    store.set(sessionUnreadAtom(id), true);
    store.set(setActiveSessionAtom, id);
    expect(store.get(sessionReplyWindowAtom(id))).toBeNull();
  });

  it('skips replies marked read elsewhere or still streaming when the reader returns', () => {
    vi.stubGlobal('window', {});
    const id = 'reply-not-new';
    store.set(setActiveSessionAtom, id);
    for (const processing of [false, true]) {
      store.set(setActiveSessionAtom, 'other');
      store.set(sessionUnreadAtom(id), true);
      store.set(sessionProcessingAtom(id), processing);
      if (!processing) store.set(markSessionsReadAtom, [id]);
      store.set(setActiveSessionAtom, id);
      store.set(sessionProcessingAtom(id), false);
      expect(store.get(sessionReplyWindowAtom(id))).toBeNull();
    }
  });

  it('clears unread for every session once, even when an id repeats', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', { electronAPI: { invoke } });

    const parent = 'mark-all-read-parent';
    const children = ['mark-all-read-child-1', 'mark-all-read-child-2'];
    for (const id of [parent, ...children]) {
      store.set(sessionUnreadAtom(id), true);
    }

    store.set(markSessionsReadAtom, [parent, ...children, parent]);

    for (const id of [parent, ...children]) {
      expect(store.get(sessionUnreadAtom(id))).toBe(false);
    }
    const persisted = invoke.mock.calls
      .filter(([channel]) => channel === 'ai:updateSessionMetadata')
      .map(([, sessionId]) => sessionId);
    expect(persisted).toEqual([parent, ...children]);
  });
});
