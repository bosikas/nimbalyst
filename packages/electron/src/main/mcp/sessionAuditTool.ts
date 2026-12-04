import { getDatabase } from '../database/initialize';
import type { AuditTurnMetrics } from '../services/ai/sessionAuditMetrics';
import { buildSessionAudit, readAuditUsage, type AuditSession } from './sessionAudit';
import { auditHistoryFromMessages, type AuditRawMessage } from './sessionAuditHistory';
import { boundSessionOutput } from './sessionOutput';
import { reviewSession, type ReviewArgs } from './sessionAuditReview';

const MESSAGE_LIMIT = 1_000;
const MAX_MESSAGE_BYTES = 192_000;
const MAX_SESSION_BYTES = 3_000_000;
const TURN_LIMIT = 100;
const DAY_MS = 86_400_000;

interface AuditMetricRow {
  started_at_ms: number;
  finished_at_ms: number;
  provider: string;
  model: string | null;
  usage_json: string | null;
  error_kind: string | null;
}

function boundedInt(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(Math.max(value, 1), max) : fallback;
}

export async function auditRecentSessions(
  workspaceId: string,
  args: ReviewArgs & { days?: number; sessions?: number; limit?: number; report?: 'overview' | 'activity' | 'review' } = {},
): Promise<string> {
  if (!workspaceId) throw new Error('A workspace is required for a session audit');
  if (args.report === 'review') return reviewSession(workspaceId, args);
  if (args.sessionId !== undefined || args.messageId !== undefined || args.offset !== undefined ||
      args.afterMessageId !== undefined || args.throughMessageId !== undefined)
    throw new Error('Select report review to inspect a session by ID');
  const days = boundedInt(args.days, 14, 90);
  const sessionLimit = boundedInt(args.sessions, 15, 30);
  const limit = boundedInt(args.limit, 5, 10);
  const sinceMs = Date.now() - days * DAY_MS;
  const since = new Date(sinceMs).toISOString();
  const db = getDatabase();
  const { rows: sessions } = await db.query<AuditSession>(
    `SELECT id, provider, model, status
     FROM ai_sessions
     WHERE workspace_id = $1 AND is_archived = 0 AND COALESCE(session_type, 'session') <> 'workstream'
       AND max(COALESCE(last_activity, ''), updated_at) >= $2
     ORDER BY max(COALESCE(last_activity, ''), updated_at) DESC, id
     LIMIT $3`,
    [workspaceId, since, sessionLimit + 1],
  );
  const samples = [];
  // Keep the worker queue available to sessions while the audit reads history.
  for (const session of sessions.slice(0, sessionLimit)) {
    const [transcript, host] = await Promise.all([
      db.query<AuditRawMessage>(
        `WITH recent AS (
           SELECT id, source, direction, created_at, metadata, content, hidden,
                  length(CAST(content AS BLOB)) + COALESCE(length(CAST(metadata AS BLOB)), 0) AS bytes
           FROM ai_agent_messages
           WHERE session_id = $1 AND created_at >= $2
           ORDER BY id DESC LIMIT $3
         ), sized AS (
           SELECT *, sum(CASE WHEN bytes <= $4 THEN bytes ELSE 0 END) OVER (ORDER BY id DESC) AS bytes_so_far
           FROM recent
         )
         SELECT id, source, direction, created_at, hidden,
           CASE WHEN bytes <= $4 AND bytes_so_far <= $5 THEN content END AS content,
           CASE WHEN bytes <= $4 AND bytes_so_far <= $5 THEN metadata END AS metadata
         FROM sized ORDER BY id DESC`,
        [session.id, since, MESSAGE_LIMIT + 1, MAX_MESSAGE_BYTES, MAX_SESSION_BYTES],
      ),
      db.query<AuditMetricRow>(
        `SELECT started_at_ms, finished_at_ms, provider, model, usage_json, error_kind
         FROM ai_session_audit_turns
         WHERE session_id = $1 AND started_at_ms >= $2
         ORDER BY started_at_ms DESC LIMIT $3`,
        [session.id, sinceMs, TURN_LIMIT + 1],
      ),
    ]);
    const metrics: AuditTurnMetrics[] = host.rows.slice(0, TURN_LIMIT).reverse().map(row => ({
      sessionId: session.id,
      provider: row.provider,
      model: row.model ?? undefined,
      startedAt: row.started_at_ms,
      finishedAt: row.finished_at_ms,
      usage: readAuditUsage(row.usage_json),
      errorKind: row.error_kind ?? undefined,
    }));
    const raw = transcript.rows.slice(0, MESSAGE_LIMIT).reverse();
    samples.push({
      session, metrics, events: await auditHistoryFromMessages(session.id, session.provider, raw),
      truncated: transcript.rows.length > MESSAGE_LIMIT || raw.some(row => row.content === null)
        || host.rows.length > TURN_LIMIT,
    });
  }
  const { activity, topErrors, biggestTurns, slowestTurns, ...coverage } = buildSessionAudit(samples, limit);
  const { tool, assistant, coordination, input, turnsWithRecordedActivity } = activity;
  const activityOnly = args.report === 'activity';
  return boundSessionOutput(JSON.stringify({
    since,
    sessionLimitReached: sessions.length > sessionLimit,
    sessionsWithTruncatedEvidence: samples.filter(sample => sample.truncated).length,
    ...coverage,
    activity: activityOnly ? activity : { tool, assistant, coordination, input, turnsWithRecordedActivity },
    ...(activityOnly ? {} : { topErrors, biggestTurns, slowestTurns }),
    measurementNotes: [
      'Time after a failure includes the rest of the turn. Tokens are measured for the whole affected turn.',
      'Old transcripts can be missing turn boundaries or per-turn usage. Coverage counts show how many turns could be ranked.',
      'Codex and Vibe usage uses deltas from cumulative counters. Gaps in provider reporting can include work from an unmeasured turn.',
      'Activity estimates use recorded text bytes. They are separate from provider-reported usage and exclude unavailable or trimmed output, reasoning, and subagent transcripts.',
      'Repeats are exact matches within the sampled part of a session. Repeated tool calls use identical recorded arguments. Wait counts cover named wait tools in the transcript. Repeats can serve a purpose.',
      'A later completion is observable. Review the linked session and event before judging the decision or outcome.',
    ],
  }));
}
