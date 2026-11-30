import { classifySessionAuditError, turnTokenUsage, type AuditTokenUsage, type AuditTurnMetrics } from '../services/ai/sessionAuditMetrics';

export interface AuditSession {
  id: string;
  provider: string;
  model: string | null;
  status: string | null;
}

export interface AuditEvent {
  id?: number;
  event_type: 'user_message' | 'turn_ended' | 'tool_call' | 'system_message';
  created_at: string;
  tool_name?: string | null;
  error_text?: string | null;
  exit_code?: number | null;
  usage_json?: string | null;
  error_at_ms?: number | null;
}

interface Failure {
  kind: string;
  tool?: string;
  at?: number;
  messageId?: number;
}

interface Turn extends AuditTurnMetrics {
  promptMessageId?: number;
  failures: Failure[];
}

export function readAuditUsage(json: string | null | undefined): AuditTokenUsage | undefined {
  if (!json) return undefined;
  try {
    const usage = JSON.parse(json) as Partial<AuditTokenUsage> | null;
    return usage ? turnTokenUsage(undefined, usage) : undefined;
  } catch {
    return undefined;
  }
}

function sumTokens(usage: AuditTokenUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
}

// Host rows have authoritative boundaries and cover inserted prompts within a
// running turn. Older transcripts can show only boundaries actually recorded.
function collectTurns(session: AuditSession, events: AuditEvent[], metrics: AuditTurnMetrics[]): Turn[] {
  const hostTurns: Turn[] = metrics.map(turn => ({ ...turn, failures: [] }));
  const turns = [...hostTurns];
  const newestHostFirst = [...hostTurns].reverse();
  let transcriptTurn: Turn | undefined;
  for (const event of events) {
    const at = Date.parse(event.created_at);
    if (!Number.isFinite(at)) continue;
    const hostTurn = newestHostFirst.find(turn => turn.startedAt <= at && turn.finishedAt >= at);
    if (event.event_type === 'user_message') {
      if (hostTurn) {
        hostTurn.promptMessageId ??= event.id;
        transcriptTurn = undefined;
      } else {
        transcriptTurn = {
          sessionId: session.id, provider: session.provider, model: session.model ?? undefined,
          startedAt: at, finishedAt: 0, promptMessageId: event.id, failures: [],
        };
        turns.push(transcriptTurn);
      }
      continue;
    }

    if (event.event_type === 'turn_ended') {
      if (!hostTurn && transcriptTurn) {
        transcriptTurn.finishedAt = at;
        // This historical producer records result.usage per turn. Other
        // providers may store thread totals or just the last model response.
        if (session.provider === 'claude-code') transcriptTurn.usage = readAuditUsage(event.usage_json);
      }
      transcriptTurn = undefined;
      continue;
    }

    let turn = hostTurn ?? transcriptTurn;
    if (!turn) {
      turn = {
        sessionId: session.id, provider: session.provider, model: session.model ?? undefined,
        startedAt: at, finishedAt: 0, failures: [],
      };
      turns.push(turn);
      transcriptTurn = turn;
    }
    const tool = event.tool_name?.match(/^[a-zA-Z0-9_.:/-]{1,80}$/)?.[0];
    let kind = classifySessionAuditError(event.error_text ?? '');
    if (kind === 'unclassified' && event.exit_code && Number.isInteger(event.exit_code)) {
      kind = `exit_${event.exit_code}`;
    }
    const observedErrorTime = event.error_at_ms === null ? undefined : (event.error_at_ms ?? at);
    turn.failures.push({ kind, tool, at: observedErrorTime, messageId: event.id });
  }

  const last = turns.reduce<Turn | undefined>((latest, turn) =>
    !latest || latest.startedAt <= turn.startedAt ? turn : latest, undefined);
  if (last && last.finishedAt === 0 && session.status === 'error') {
    last.errorKind = [...last.failures].reverse().find(failure => !failure.tool)?.kind ?? 'unclassified';
  }
  for (const turn of turns) {
    if (turn.errorKind && !turn.failures.some(failure => !failure.tool && failure.kind === turn.errorKind)) {
      turn.failures.push({ kind: turn.errorKind, at: turn.finishedAt || turn.startedAt });
    }
  }
  return turns;
}

function evidence(turn: Turn) {
  return {
    sessionId: turn.sessionId,
    sessionLink: `nimbalyst://session/${encodeURIComponent(turn.sessionId)}`,
    startedAt: new Date(turn.startedAt).toISOString(),
    promptMessageId: turn.promptMessageId,
    provider: turn.provider,
    model: turn.model,
  };
}

function turnResult(turn: Turn) {
  return {
    ...evidence(turn),
    elapsedMs: turn.finishedAt >= turn.startedAt ? turn.finishedAt - turn.startedAt : undefined,
    totalTokens: turn.usage ? sumTokens(turn.usage) : undefined,
    usage: turn.usage,
    errorKind: turn.errorKind,
  };
}

export function buildSessionAudit(
  input: Array<{ session: AuditSession; events: AuditEvent[]; metrics: AuditTurnMetrics[] }>,
  limit: number,
) {
  const turns = input.flatMap(({ session, events, metrics }) => collectTurns(session, events, metrics));
  const groups = new Map<string, {
    kind: string; tool?: string; provider?: string; sessions: Set<string>; occurrences: number;
    blockedTurns: number; repeatsInTurn: number; laterCompletedTurns: number;
    elapsedAfterFirstErrorMs: number; turnsWithMeasuredTimeAfterError: number;
    tokensOnAffectedTurns: number; turnsWithMeasuredTokens: number;
    example: ReturnType<typeof evidence> & { errorMessageId?: number; outcome: string };
  }>();
  for (const turn of turns) {
    const seen = new Set<string>();
    for (const failure of turn.failures) {
      const key = JSON.stringify([failure.kind, failure.tool ?? null, failure.tool ? null : turn.provider]);
      const blocked = !failure.tool && turn.errorKind === failure.kind;
      const outcome = blocked ? 'blocked' : turn.finishedAt > 0 && !turn.errorKind ? 'later_completed' : 'unknown';
      const group = groups.get(key) ?? {
        kind: failure.kind, tool: failure.tool, provider: failure.tool ? undefined : turn.provider,
        sessions: new Set<string>(), occurrences: 0, blockedTurns: 0, repeatsInTurn: 0,
        laterCompletedTurns: 0, elapsedAfterFirstErrorMs: 0, turnsWithMeasuredTimeAfterError: 0,
        tokensOnAffectedTurns: 0, turnsWithMeasuredTokens: 0,
        example: { ...evidence(turn), errorMessageId: failure.messageId, outcome },
      };
      groups.set(key, group);
      group.sessions.add(turn.sessionId);
      group.occurrences++;
      if (seen.has(key)) {
        group.repeatsInTurn++;
        continue;
      }
      seen.add(key);
      if (blocked) {
        group.blockedTurns++;
        if (group.example.outcome !== 'blocked') {
          group.example = { ...evidence(turn), errorMessageId: failure.messageId, outcome };
        }
      }
      if (outcome === 'later_completed') {
        group.laterCompletedTurns++;
        if (failure.at !== undefined && turn.finishedAt >= failure.at) {
          group.elapsedAfterFirstErrorMs += turn.finishedAt - failure.at;
          group.turnsWithMeasuredTimeAfterError++;
        }
      }
      if (turn.usage) {
        group.tokensOnAffectedTurns += sumTokens(turn.usage);
        group.turnsWithMeasuredTokens++;
      }
    }
  }

  const measuredTurns = turns.map(turnResult);
  const byTokens = measuredTurns.filter(turn => turn.totalTokens !== undefined)
    .sort((a, b) => b.totalTokens! - a.totalTokens!);
  const byTime = measuredTurns.filter(turn => turn.elapsedMs !== undefined)
    .sort((a, b) => b.elapsedMs! - a.elapsedMs!);
  return {
    sessionsScanned: input.length,
    turnsScanned: turns.length,
    turnsWithMeasuredTokens: byTokens.length,
    turnsWithMeasuredElapsedTime: byTime.length,
    topErrors: [...groups.values()].sort((a, b) =>
      b.blockedTurns - a.blockedTurns ||
      b.elapsedAfterFirstErrorMs - a.elapsedAfterFirstErrorMs ||
      b.sessions.size - a.sessions.size || b.occurrences - a.occurrences,
    ).slice(0, limit).map(({ sessions, ...group }) => ({ affectedSessions: sessions.size, ...group })),
    biggestTurns: byTokens.slice(0, limit),
    slowestTurns: byTime.slice(0, limit),
  };
}
