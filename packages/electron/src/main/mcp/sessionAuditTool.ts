import { getDatabase } from '../database/initialize';
import type { AuditTurnMetrics } from '../services/ai/sessionAuditMetrics';
import { buildSessionAudit, readAuditUsage, type AuditEvent, type AuditSession } from './sessionAudit';
import { boundSessionOutput } from './sessionOutput';

const EVENT_LIMIT = 500;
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
  args: { days?: number; sessions?: number; limit?: number } = {},
): Promise<string> {
  if (!workspaceId) throw new Error('A workspace is required for a session audit');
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
      db.query<(AuditEvent | { id: null }) & { scanned_count: number }>(
        `WITH recent AS (
           SELECT id, sequence, event_type, created_at,
                  CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS data
           FROM ai_transcript_events
           WHERE session_id = $1 AND created_at >= $2 AND subagent_id IS NULL
           ORDER BY sequence DESC LIMIT $3
         ), relevant AS (
           SELECT * FROM recent
           WHERE event_type IN ('user_message', 'turn_ended')
             OR (event_type = 'system_message' AND json_extract(data, '$.systemType') IN ('error', 'permission_denied'))
             OR (event_type = 'tool_call' AND (
               json_extract(data, '$.status') = 'error' OR json_extract(data, '$.isError') = 1
               OR json_extract(data, '$.exitCode') <> 0
             ))
         )
         SELECT id, event_type, created_at, (SELECT count(*) FROM recent) AS scanned_count,
           CASE WHEN event_type = 'tool_call' THEN json_extract(data, '$.toolName') END AS tool_name,
           CASE WHEN event_type = 'tool_call' THEN json_extract(data, '$.exitCode') END AS exit_code,
           CASE WHEN event_type IN ('system_message', 'tool_call')
             THEN substr(COALESCE(json_extract(data, '$.text'), json_extract(data, '$.result'), ''), 1, 1200)
             END AS error_text,
           CASE WHEN event_type = 'turn_ended' THEN json_extract(data, '$.cumulativeUsage') END AS usage_json
         FROM (SELECT 1) LEFT JOIN relevant ON 1 = 1
         ORDER BY sequence`,
        [session.id, since, EVENT_LIMIT + 1],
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
    samples.push({
      session, metrics, events: transcript.rows.filter(row => row.id !== null),
      truncated: (transcript.rows[0]?.scanned_count ?? 0) > EVENT_LIMIT || host.rows.length > TURN_LIMIT,
    });
  }
  const summary = buildSessionAudit(samples, limit);
  return boundSessionOutput(JSON.stringify({
    since,
    sessionLimitReached: sessions.length > sessionLimit,
    sessionsWithTruncatedEvidence: samples.filter(sample => sample.truncated).length,
    ...summary,
    measurementNotes: [
      'Time after a failure includes the rest of the turn. Tokens are measured for the whole affected turn.',
      'Old transcripts can be missing turn boundaries or per-turn usage. Coverage counts show how many turns could be ranked.',
      'Codex and Vibe usage uses deltas from cumulative counters. Gaps in provider reporting can include work from an unmeasured turn.',
      'A later completion is observable. Review the linked session and event before judging the decision or outcome.',
    ],
  }));
}
