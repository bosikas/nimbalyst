/** Order callbacks capture only their ordering data, never a component render. */
type OrderableSession = { id: string; createdAt: number; updatedAt: number; lastPromptAt?: number };

/** A session fades in the list after an hour without activity, unless it is working or waiting for you. */
export const SESSION_IDLE_AFTER_MS = 60 * 60 * 1000;
export function isSessionIdle(lastActivityAt: number, now: number, state: { working: boolean; needsYou: boolean; open: boolean }): boolean {
  if (state.working || state.needsYou || state.open || !lastActivityAt) return false;
  return now - lastActivityAt >= SESSION_IDLE_AFTER_MS;
}

/** The time a row shows: the one its list sorts and groups by, so "2 hrs ago" never sits under Today by mistake. */
export function sessionRowTimestamp(sortBy: 'updated' | 'created', createdAt: number, updatedAt: number | undefined, lastPromptAt: number): { timestamp: number; timestampLabel: string } {
  if (sortBy === 'updated') return { timestamp: updatedAt || createdAt, timestampLabel: 'updated' };
  if (lastPromptAt > createdAt) return { timestamp: lastPromptAt, timestampLabel: 'last message' };
  return { timestamp: createdAt, timestampLabel: 'created' };
}

export function getLiveSessionOrderTimestamp(
  session: OrderableSession,
  options: {
    sortBy: 'updated' | 'created';
    mode: 'chat' | 'agent';
    turnActivity: Map<string, number>;
    /** The Sessions list: 'created' orders by the user's latest message, falling back to creation. */
    byLastPrompt?: boolean;
  }
): number {
  const { sortBy, mode, turnActivity, byLastPrompt } = options;
  if (sortBy === 'created') {
    if (!byLastPrompt) return session.createdAt;
    // A turn starts when a message is sent, so the live turn boundary is the
    // newest prompt until the next list refresh brings lastPromptAt.
    return Math.max(session.createdAt, session.lastPromptAt ?? 0, turnActivity.get(session.id) ?? 0);
  }
  if (mode === 'agent') {
    const turnBoundaryTimestamp = turnActivity.get(session.id);
    if (turnBoundaryTimestamp !== undefined) {
      return turnBoundaryTimestamp;
    }
  }
  return session.updatedAt || session.createdAt;
}


export function createCommittedRankBuilder(
  sessionRegistry: ReadonlyMap<string, OrderableSession>,
  displayOrderRankMap: ReadonlyMap<string, number>,
) {
  return (nextMap: Map<string, number>): Map<string, number> => {
    const rankedSessions = Array.from(sessionRegistry.values())
      .sort((a, b) => {
        const timestampDiff = compareNumbersDesc(
          nextMap.get(a.id) ?? 0,
          nextMap.get(b.id) ?? 0,
        );
        if (timestampDiff !== 0) return timestampDiff;

        const previousRankA = displayOrderRankMap.get(a.id);
        const previousRankB = displayOrderRankMap.get(b.id);
        if (previousRankA !== undefined && previousRankB !== undefined && previousRankA !== previousRankB) {
          return compareNumbersAsc(previousRankA, previousRankB);
        }

        const createdDiff = compareNumbersDesc(a.createdAt, b.createdAt);
        if (createdDiff !== 0) return createdDiff;

        return a.id.localeCompare(b.id);
      });
    return new Map(rankedSessions.map((session, index) => [session.id, index]));
  };
}

export function createSessionOrder({
  sortBy, mode, workspaceTurnActivity, useThrottledTurnOrdering,
  displayOrderTimestampMap, displayOrderRankMap, byLastPrompt,
}: {
  sortBy: 'updated' | 'created';
  byLastPrompt?: boolean;
  mode: 'chat' | 'agent';
  workspaceTurnActivity: Map<string, number>;
  useThrottledTurnOrdering: boolean;
  displayOrderTimestampMap: Map<string, number>;
  displayOrderRankMap: Map<string, number>;
}) {
  const getDisplayedOrderTimestamp = (session: OrderableSession) => {
    const liveTimestamp = getLiveSessionOrderTimestamp(session, {
      sortBy,
      mode,
      turnActivity: workspaceTurnActivity,
      byLastPrompt,
    });
    if (!useThrottledTurnOrdering) {
      return liveTimestamp;
    }
    return displayOrderTimestampMap.get(session.id) ?? liveTimestamp;
  };
  const getDisplayedOrderRank = (sessionId: string) => {
    return displayOrderRankMap.get(sessionId) ?? Number.MAX_SAFE_INTEGER;
  };
  const compareSessionOrder = (
    a: OrderableSession,
    b: OrderableSession
  ) => {
    const timestampDiff = compareNumbersDesc(
      getDisplayedOrderTimestamp(a),
      getDisplayedOrderTimestamp(b),
    );
    if (timestampDiff !== 0) return timestampDiff;

    const rankDiff = compareNumbersAsc(
      getDisplayedOrderRank(a.id),
      getDisplayedOrderRank(b.id),
    );
    if (rankDiff !== 0) return rankDiff;

    const createdDiff = compareNumbersDesc(a.createdAt, b.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  };
  return { getDisplayedOrderTimestamp, getDisplayedOrderRank, compareSessionOrder };
}

function compareNumbersDesc(a: number, b: number): number { return b - a; }
function compareNumbersAsc(a: number, b: number): number { return a - b; }
