// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createCommittedRankBuilder, createSessionOrder, getLiveSessionOrderTimestamp, isSessionIdle, SESSION_IDLE_AFTER_MS, sessionRowTimestamp } from '../sessionHistoryOrder';
import { createStore } from 'jotai';
import { createTodayActivityGroupsAtom, createWorkAttentionCountAtom } from '../sessionTodayActivity';
import { matchesSessionWorkSearch, matchesWorkSummaryFilter, readSessionWorkSummary, type SessionWorkSummary } from '@nimbalyst/runtime/ai/sessionWorkSummary';
import {
  sessionChildrenAtom, sessionHasPendingInteractivePromptAtom, sessionPendingPromptAtom,
  sessionProcessingAtom, sessionRegistryAtom, type SessionMeta,
} from '../../../store/atoms/sessions';

const a = { id: 'a', createdAt: 10, updatedAt: 30 };
const b = { id: 'b', createdAt: 20, updatedAt: 25 };

describe('session history ordering', () => {
  it('uses creation time, message time, or turn boundaries for the selected mode', () => {
    const options = { sortBy: 'updated' as const, mode: 'agent' as const, turnActivity: new Map([['a', 50]]) };
    expect(getLiveSessionOrderTimestamp(a, options)).toBe(50);
    expect(getLiveSessionOrderTimestamp(a, { ...options, mode: 'chat' })).toBe(30);
    expect(getLiveSessionOrderTimestamp(a, { ...options, sortBy: 'created' })).toBe(10);
    expect(getLiveSessionOrderTimestamp({ ...a, updatedAt: 0 }, { ...options, mode: 'chat' })).toBe(10);
  });

  it('orders the Sessions list by the latest user message, live turn or stored, and falls back to creation', () => {
    const options = { sortBy: 'created' as const, mode: 'agent' as const, turnActivity: new Map<string, number>(), byLastPrompt: true };
    const older = { id: 'older', createdAt: 10, updatedAt: 90, lastPromptAt: 40 };
    const newer = { id: 'newer', createdAt: 20, updatedAt: 25 };
    expect(getLiveSessionOrderTimestamp(older, options)).toBe(40);
    expect(getLiveSessionOrderTimestamp(newer, options)).toBe(20);
    const sent = { ...options, turnActivity: new Map([['newer', 60]]) };
    const order = createSessionOrder({ ...sent, workspaceTurnActivity: sent.turnActivity, useThrottledTurnOrdering: false, displayOrderTimestampMap: new Map(), displayOrderRankMap: new Map() });
    expect([older, newer].sort(order.compareSessionOrder).map(s => s.id)).toEqual(['newer', 'older']);
    expect(getLiveSessionOrderTimestamp(older, { ...options, byLastPrompt: false })).toBe(10);
  });

  it('holds displayed order while live turns change, then uses rank and creation time to break ties', () => {
    const options = {
      sortBy: 'updated' as const, mode: 'agent' as const,
      workspaceTurnActivity: new Map([['a', 100]]),
      useThrottledTurnOrdering: true,
      displayOrderTimestampMap: new Map([['a', 5], ['b', 5]]),
      displayOrderRankMap: new Map([['a', 1], ['b', 0]]),
    };
    const held = createSessionOrder(options);
    expect([a, b].sort(held.compareSessionOrder)).toEqual([b, a]);
    expect(held.getDisplayedOrderRank('missing')).toBe(Number.MAX_SAFE_INTEGER);
    expect(createSessionOrder({ ...options, useThrottledTurnOrdering: false }).compareSessionOrder(a, b)).toBeLessThan(0);
    expect(createSessionOrder({ ...options, displayOrderRankMap: new Map() }).compareSessionOrder(a, b)).toBeGreaterThan(0);
    expect(held.getDisplayedOrderTimestamp({ ...a, id: 'z' })).toBe(30);
    const tied = createSessionOrder({ ...options, sortBy: 'created', useThrottledTurnOrdering: false, displayOrderRankMap: new Map() });
    expect(tied.compareSessionOrder(a, { ...a, id: 'z' })).toBeLessThan(0);
  });

  it('commits new timestamps while retaining previous tie order and placing new ties deterministically', () => {
    const registry = new Map([['a', a], ['b', b], ['c', { ...b, id: 'c' }]]);
    const build = createCommittedRankBuilder(registry, new Map([['a', 0], ['b', 1]]));
    expect([...build(new Map([['a', 1], ['b', 1], ['c', 2]])).keys()]).toEqual(['c', 'a', 'b']);
    const fresh = createCommittedRankBuilder(registry, new Map());
    expect([...fresh(new Map()).keys()]).toEqual(['b', 'c', 'a']);
  });

  it('keeps three sessions in creation order as their turns are recorded', () => {
    const c = { id: 'c', createdAt: 21, updatedAt: 25 };
    const turnActivity = new Map<string, number>();
    const ordered = () => createSessionOrder({
      sortBy: 'created',
      mode: 'agent',
      workspaceTurnActivity: turnActivity,
      useThrottledTurnOrdering: false,
      displayOrderTimestampMap: new Map(),
      displayOrderRankMap: new Map(),
    });
    for (const [index, session] of [c, a, b].entries()) {
      turnActivity.set(session.id, 100 + index);
      expect([a, b, c].sort(ordered().compareSessionOrder).map(session => session.id)).toEqual(['c', 'b', 'a']);
    }
  });
});

describe('row time', () => {
  it('shows the last message time when the list sorts by it, matching the group the row sits in', () => {
    const session = { id: 'a', createdAt: 1_000, updatedAt: 5_000, lastPromptAt: 9_000 };
    const order = getLiveSessionOrderTimestamp(session, { sortBy: 'created', mode: 'agent', turnActivity: new Map(), byLastPrompt: true });
    expect(sessionRowTimestamp('created', session.createdAt, session.updatedAt, session.lastPromptAt)).toEqual({ timestamp: order, timestampLabel: 'last message' });
    expect(sessionRowTimestamp('created', 1_000, 5_000, 0)).toEqual({ timestamp: 1_000, timestampLabel: 'created' });
    expect(sessionRowTimestamp('updated', 1_000, 5_000, 9_000)).toEqual({ timestamp: 5_000, timestampLabel: 'updated' });
  });
});

describe('idle sessions', () => {
  const now = 10 * SESSION_IDLE_AFTER_MS;
  const quiet = { working: false, needsYou: false, open: false };
  it('fades a session after an hour without activity', () => {
    expect(isSessionIdle(now - SESSION_IDLE_AFTER_MS + 60_000, now, quiet)).toBe(false);
    expect(isSessionIdle(now - SESSION_IDLE_AFTER_MS, now, quiet)).toBe(true);
  });
  it('never fades a session that is working, waiting for you or open', () => {
    const old = now - 5 * SESSION_IDLE_AFTER_MS;
    expect(isSessionIdle(old, now, { ...quiet, working: true })).toBe(false);
    expect(isSessionIdle(old, now, { ...quiet, needsYou: true })).toBe(false);
    expect(isSessionIdle(old, now, { ...quiet, open: true })).toBe(false);
  });
});

describe('Today live activity sections', () => {
  const group = { id: 'worktree', sessions: ['root', 'sibling'] };
  const idle = { id: 'idle', sessions: ['idle'] };
  function setup() {
    const store = createStore();
    const rows = [
      { id: 'root', phase: 'complete' }, { id: 'sibling' },
      { id: 'child', parentSessionId: 'root' },
      { id: 'grandchild', parentSessionId: 'child' }, { id: 'idle' },
    ] as SessionMeta[];
    store.set(sessionRegistryAtom, new Map(rows.map(row => [row.id, row])));
    const sections = createTodayActivityGroupsAtom([group, idle], item => item.sessions);
    return { store, sections };
  }

  it('keeps a worktree together when a collapsed nested descendant starts and finishes', () => {
    const { store, sections } = setup();
    expect(store.get(sections).Idle).toEqual([group, idle]);
    store.set(sessionProcessingAtom('grandchild'), true);
    expect(store.get(sections)).toEqual({ Running: [group], 'Needs you': [], Idle: [idle] });
    store.set(sessionProcessingAtom('grandchild'), false);
    expect(store.get(sections).Idle).toEqual([group, idle]);
  });

  it('shows a blocked turn as waiting even while its transport reports processing', () => {
    const { store, sections } = setup();
    store.set(sessionProcessingAtom('child'), true);
    store.set(sessionHasPendingInteractivePromptAtom('child'), true);
    expect(store.get(sections)).toEqual({ Running: [], 'Needs you': [group], Idle: [idle] });
    store.set(sessionHasPendingInteractivePromptAtom('child'), false);
    expect(store.get(sections).Running).toEqual([group]);
  });

  it('prioritizes a running sibling over another descendant waiting for input', () => {
    const { store, sections } = setup();
    store.set(sessionHasPendingInteractivePromptAtom('grandchild'), true);
    store.set(sessionProcessingAtom('sibling'), true);
    expect(store.get(sections).Running).toEqual([group]);
    store.set(sessionProcessingAtom('sibling'), false);
    expect(store.get(sections)['Needs you']).toEqual([group]);
    expect(store.get(createWorkAttentionCountAtom(['root', 'child']))).toBe(1);
    expect(store.get(createWorkAttentionCountAtom(['root'], true))).toBe(1);
  });

  it('keeps queued work out of Idle without claiming it needs human input', () => {
    const { store, sections } = setup();
    store.set(sessionPendingPromptAtom('idle'), true);
    expect(store.get(sections)).toEqual({ Running: [idle], 'Needs you': [], Idle: [group] });
  });

  it('includes loaded descendants absent from the list snapshot, with cycle protection', () => {
    const { store, sections } = setup();
    store.set(sessionChildrenAtom('root'), ['unlisted']);
    store.set(sessionChildrenAtom('unlisted'), ['root']);
    store.set(sessionProcessingAtom('unlisted'), true);
    expect(store.get(sections).Running).toEqual([group]);
  });

  it('ignores archived descendants and preserves the incoming order within each section', () => {
    const { store, sections } = setup();
    const registry = new Map(store.get(sessionRegistryAtom));
    registry.set('grandchild', { ...registry.get('grandchild')!, isArchived: true });
    store.set(sessionRegistryAtom, registry);
    store.set(sessionProcessingAtom('grandchild'), true);
    expect(store.get(sections).Idle).toEqual([group, idle]);
    store.set(sessionProcessingAtom('root'), true);
    store.set(sessionProcessingAtom('idle'), true);
    expect(store.get(sections).Running).toEqual([group, idle]);
  });

  it('does not manufacture empty items or change group membership', () => {
    const store = createStore();
    const sections = createTodayActivityGroupsAtom([], () => []);
    expect(store.get(sections)).toEqual({ Running: [], 'Needs you': [], Idle: [] });
  });

  it.each(['review', 'blocked'] as const)('does not turn a generated %s summary into a human input request', attention => {
    const { store, sections } = setup();
    const registry = new Map(store.get(sessionRegistryAtom));
    registry.set('grandchild', { ...registry.get('grandchild')!, workSummary: { attention } as SessionWorkSummary });
    store.set(sessionRegistryAtom, registry);
    expect(store.get(sections)['Needs you']).toEqual([]);
    expect(store.get(sections).Idle).toEqual([group, idle]);
    expect(store.get(createWorkAttentionCountAtom(['root']))).toBe(0);
    store.set(sessionHasPendingInteractivePromptAtom('grandchild'), true);
    expect(store.get(sections)['Needs you']).toEqual([group]);
    expect(store.get(createWorkAttentionCountAtom(['root']))).toBe(1);
    store.set(sessionProcessingAtom('sibling'), true);
    expect(store.get(sections).Running).toEqual([group]);
    expect(store.get(sections).Idle).toEqual([idle]);
  });
});

describe('session scope search and filters', () => {
  const summary: SessionWorkSummary = { scope: 'Marilyst customization, context visibility and session navigation.', remaining: 'Install and verify the local build.', attention: 'review', areas: ['Navigation', 'Build performance'], state: 'ready', coverage: 'complete', updatedAt: 100, throughMessageId: 12 };
  const session = { title: 'Old session name', workSummary: summary };
  it('finds the whole-session scope, pending work and areas even when the title does not mention them', () => {
    expect(matchesSessionWorkSearch(session, 'context navigation')).toBe(true);
    expect(matchesSessionWorkSearch(session, 'install BUILD')).toBe(true);
    expect(matchesSessionWorkSearch(session, 'performance')).toBe(true);
    expect(matchesSessionWorkSearch(session, 'unrelated')).toBe(false);
  });
  it('supports remaining-work, review, blocker and exact area filters without inventing summaries', () => {
    expect(matchesWorkSummaryFilter(summary, 'review')).toBe(true);
    expect(matchesWorkSummaryFilter(summary, 'remaining')).toBe(true);
    expect(matchesWorkSummaryFilter(summary, 'blocked')).toBe(false);
    expect(matchesWorkSummaryFilter(summary, 'area:navigation')).toBe(true);
    expect(matchesWorkSummaryFilter(undefined, 'all')).toBe(true);
    expect(matchesWorkSummaryFilter(undefined, 'review')).toBe(false);
    expect(matchesWorkSummaryFilter({ ...summary, attention: 'none' }, 'remaining')).toBe(false);
    expect(matchesWorkSummaryFilter({ ...summary, attention: 'none', coverage: 'partial' }, 'remaining')).toBe(true);
  });
  it('validates SQLite text and rejects malformed or oversized metadata before rendering it', () => {
    expect(readSessionWorkSummary(JSON.stringify(summary))).toEqual(summary);
    expect(readSessionWorkSummary({ ...summary, scope: 'x'.repeat(221) })).toBeUndefined();
    expect(readSessionWorkSummary({ ...summary, attention: 'complete' })).toBeUndefined();
    expect(readSessionWorkSummary({ ...summary, evidencePath: { arbitrary: true } })).toBeUndefined();
  });
});
