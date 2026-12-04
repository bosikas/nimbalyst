import { extractSearchable } from '@nimbalyst/runtime/ai/server/transcript/searchableTextExtractor';
import { getDatabase } from '../database/initialize';
import { classifySessionAuditError } from '../services/ai/sessionAuditMetrics';
import { auditHistoryFromMessages, type AuditRawMessage } from './sessionAuditHistory';
import { isSyntheticPrompt } from './sessionCoachingSignals';

const PAGE_ROWS = 32;
const PREVIEW_CHARS = 100;
const DETAIL_CHARS = 1200;
const SCAN_ROWS = 512;
const MAX_PAGE_BYTES = 8000;

export interface ReviewArgs {
  sessionId?: string;
  afterMessageId?: number;
  throughMessageId?: number;
  messageId?: number;
  offset?: number;
}

interface ReviewRow extends AuditRawMessage {
  message_kind: string | null;
  preview: string | null;
  text_length: number;
  content_length: number;
  cue_text: string | null;
}

// These are passages worth comparing with the surrounding evidence. A quoted
// phrase, negation, or hypothetical can match without being an actual issue.
function reviewCue(kind: string | null, text: string | null) {
  if (!text) return undefined;
  const pattern = kind === 'user'
    ? /\b(still (?:fails?|broken|missing|doesn.t work)|you missed|that.s (?:wrong|incorrect)|I asked (?:for|you to))\b/i
    : /\b(all (?:checks|tests) pass(?:ed)?|verified|fixed|completed successfully)\b/i;
  const match = pattern.exec(text);
  if (!match) return undefined;
  const start = Math.max(0, match.index - 25);
  return { kind: kind === 'user' ? 'possible_correction' : 'completion_claim',
    offset: Array.from(text.slice(0, start)).length, excerpt: text.slice(start, match.index + match[0].length + 35) };
}

function integer(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function legacyEvidence(row: AuditRawMessage) {
  if (row.content === null || row.hidden) return;
  let metadata = null;
  try { metadata = row.metadata && JSON.parse(row.metadata); } catch { /* Older records can lack valid metadata. */ }
  const { searchableText, messageKind } = extractSearchable({ ...row, content: row.content, metadata, hidden: false });
  if (messageKind === 'meta') return;
  return { kind: messageKind, text: searchableText, toolBody: messageKind === 'tool' ? row.content : null };
}

function ranges(ids: number[]) {
  const result: [number, number][] = [];
  for (const id of ids) {
    const last = result.at(-1);
    if (last && last[1] + 1 === id) last[1] = id;
    else result.push([id, id]);
  }
  return result;
}

export async function reviewSession(workspaceId: string, args: ReviewArgs): Promise<string> {
  const { sessionId, afterMessageId, throughMessageId, messageId, offset } = args;
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Review requires a sessionId');
  const db = getDatabase();
  const session = (await db.query<{ provider: string }>(
    'SELECT provider FROM ai_sessions WHERE workspace_id = $1 AND id = $2', [workspaceId, sessionId],
  )).rows[0];
  if (!session) throw new Error('Session not found in this workspace');

  if (messageId !== undefined) {
    if (!integer(messageId, 1) || !integer(offset ?? 0, 0) || afterMessageId !== undefined || throughMessageId !== undefined)
      throw new Error('Supply a positive messageId and an optional nonnegative character offset for evidence');
    const start = offset ?? 0;
    // Only tool rows fall back to the provider envelope. Other envelopes can
    // contain private reasoning or protocol fields absent from the transcript.
    let row = (await db.query<{ excerpt: string; chars: number; representation: string }>(
      `WITH evidence AS (
         SELECT COALESCE(NULLIF(searchable_text, ''), CASE WHEN message_kind = 'tool' THEN content END) AS body,
                CASE WHEN NULLIF(searchable_text, '') IS NULL THEN 'saved' ELSE 'visible' END AS representation
         FROM ai_agent_messages WHERE session_id = $1 AND id = $2 AND NOT hidden
       ) SELECT substr(body, $3, $4) AS excerpt, length(body) AS chars, representation FROM evidence WHERE body IS NOT NULL`,
      [sessionId, messageId, start + 1, DETAIL_CHARS],
    )).rows[0];
    if (!row) {
      const old = (await db.query<AuditRawMessage>(
        `SELECT source, direction, content, CAST(metadata AS TEXT) AS metadata, hidden FROM ai_agent_messages
         WHERE session_id = $1 AND id = $2 AND NOT hidden AND message_kind IS NULL
           AND length(content) <= 32000 AND COALESCE(length(CAST(metadata AS TEXT)), 0) <= 8000`, [sessionId, messageId],
      )).rows[0];
      const projected = old && legacyEvidence(old);
      const body = projected?.text || projected?.toolBody;
      if (body && projected) {
        const chars = Array.from(body);
        row = { excerpt: chars.slice(start, start + DETAIL_CHARS).join(''), chars: chars.length,
          representation: projected.text ? 'visible' : 'saved' };
      }
    }
    if (!row) throw new Error('No visible evidence for this message in this session');
    if (start > row.chars) throw new Error('Evidence offset exceeds the message length');
    return JSON.stringify({ sessionId, messageId, offset: start, ...row,
      nextOffset: start + DETAIL_CHARS < row.chars ? start + DETAIL_CHARS : null });
  }

  const after = afterMessageId ?? 0;
  if (offset !== undefined || !integer(after, 0) || (afterMessageId === undefined) !== (throughMessageId === undefined)
    || (throughMessageId !== undefined && !integer(throughMessageId, after)))
    throw new Error('Continue with the afterMessageId and throughMessageId returned together by the previous page');
  const lastId = Number((await db.query<{ id: number }>(
    'SELECT id FROM ai_agent_messages WHERE session_id = $1 ORDER BY id DESC LIMIT 1', [sessionId],
  )).rows[0]?.id ?? 0);
  const through = throughMessageId ?? lastId;
  if (through > lastId) throw new Error('Snapshot end is beyond the latest saved message');
  // Keep the provider projection bounded even for megabyte-sized tool output.
  // Its entire saved body remains addressable in the evidence reader.
  const page = (await db.query<ReviewRow>(
    `WITH candidates AS (
       SELECT id, CASE WHEN hidden OR (message_kind = 'meta' AND searchable_text IS NULL) THEN 0 ELSE 1 END AS visible
       FROM ai_agent_messages WHERE session_id = $1 AND id > $2 AND id <= $3 ORDER BY id LIMIT $5
     ), ranked AS (
       SELECT id, SUM(visible) OVER (ORDER BY id) AS visible_count FROM candidates
     )
     SELECT m.id, source, direction, created_at, hidden, message_kind,
       CASE WHEN NOT hidden THEN substr(searchable_text, 1, $4) END AS preview,
       CASE WHEN NOT hidden AND message_kind IN ('user', 'assistant') THEN substr(searchable_text, 1, 32000) END AS cue_text,
       CASE WHEN NOT hidden THEN length(searchable_text) ELSE 0 END AS text_length,
       CASE WHEN NOT hidden THEN length(content) ELSE 0 END AS content_length,
       CASE WHEN NOT hidden AND COALESCE(message_kind, '') <> 'meta' AND length(content) <= 32000 AND COALESCE(length(CAST(metadata AS TEXT)), 0) <= 8000 THEN content END AS content,
       CASE WHEN NOT hidden AND COALESCE(message_kind, '') <> 'meta' AND length(CAST(metadata AS TEXT)) <= 8000 THEN CAST(metadata AS TEXT) END AS metadata
     FROM ranked JOIN ai_agent_messages m ON m.id = ranked.id WHERE visible_count <= $6 ORDER BY m.id`,
    [sessionId, after, through, PREVIEW_CHARS, SCAN_ROWS, PAGE_ROWS],
  )).rows;
  for (const row of page) {
    row.id = Number(row.id);
    if (row.message_kind !== null) continue;
    const projected = legacyEvidence(row);
    if (!projected) continue;
    row.message_kind = projected.kind;
    if (projected.text && !row.preview) {
      const chars = Array.from(projected.text);
      row.preview = chars.slice(0, PREVIEW_CHARS).join('');
      row.text_length = chars.length;
      row.cue_text = projected.text;
    }
  }
  let length = page.length;
  for (;;) {
    const output = await summarizePage(sessionId, session.provider, after, through, page.slice(0, length));
    if (Buffer.byteLength(output) <= MAX_PAGE_BYTES || length <= 1) return output;
    length = Math.ceil(length / 2);
  }
}

async function summarizePage(sessionId: string, provider: string, after: number, through: number, page: ReviewRow[]) {
  const events = await auditHistoryFromMessages(sessionId, provider, page);
  const signals = events.flatMap(event => {
    const activity = event.activity;
    if (!event.is_failure && !event.error_text && activity?.kind !== 'tool') return [];
    return [{ messageId: event.id ?? null, at: event.created_at,
      tool: event.tool_name?.slice(0, 80), failure: event.is_failure || event.error_text
        ? classifySessionAuditError(event.error_text || '') : undefined,
      estimatedOutputTokens: activity?.hasOutput ? activity.estimatedTokens : undefined,
      wait: activity?.isWait || undefined,
      durationMs: event.error_at_ms == null ? undefined : event.error_at_ms - Date.parse(event.created_at) }];
  });
  const hiddenIds: number[] = [];
  const metadataIds: number[] = [];
  const messages = page.flatMap(row => {
    if (row.hidden) { hiddenIds.push(row.id); return []; }
    if (row.message_kind === 'meta' && !row.preview) { metadataIds.push(row.id); return []; }
    const kind = row.message_kind === 'user' && isSyntheticPrompt(row.cue_text ?? '', row.metadata)
      ? 'coordination' : row.message_kind ?? 'unclassified';
    return [{ id: row.id, at: row.created_at, kind,
      excerpt: row.preview || undefined, moreText: (row.text_length > PREVIEW_CHARS) || undefined,
      cue: kind === 'user' || kind === 'assistant' ? reviewCue(kind, row.cue_text) : undefined,
      evidenceUnavailable: !row.preview && row.message_kind !== 'tool' || undefined,
      savedChars: row.content_length, providerAnalysisSkipped: row.content === null || undefined }];
  });
  const last = page.at(-1)?.id ?? after;
  return JSON.stringify({ sessionId, throughMessageId: through, afterMessageId: after,
    scannedRows: page.length, messages, hiddenRanges: ranges(hiddenIds), metadataRanges: ranges(metadataIds), signals: signals.slice(0, PAGE_ROWS),
    omittedSignals: Math.max(0, signals.length - PAGE_ROWS),
    omittedSignalMessageIds: [...new Set(signals.slice(PAGE_ROWS).map(signal => signal.messageId))],
    next: page.length && last < through ? { sessionId, report: 'review', throughMessageId: through, afterMessageId: last } : null,
    guidance: 'Follow next until null. Compare requests and answers using messageId and nextOffset. Inspect tool evidence for ambiguous outcomes, omitted signals or calls spanning pages. Signals describe available provider events. Report unread evidence separately from findings.' });
}
