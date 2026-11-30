import { rawMessagesToCanonicalEvents } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import type { AuditEvent } from './sessionAudit';

export interface AuditRawMessage {
  id: number;
  source: string;
  direction: RawMessage['direction'];
  created_at: string;
  metadata: string | null;
  content: string | null;
  hidden: number;
}

function objectJson(text: string | null): Record<string, unknown> | undefined {
  try {
    const data: unknown = text ? JSON.parse(text) : undefined;
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export async function auditHistoryFromMessages(
  sessionId: string,
  provider: string,
  rows: AuditRawMessage[],
): Promise<AuditEvent[]> {
  const messages = rows.flatMap(row => row.content === null ? [] : [{
    id: row.id, sessionId, source: row.source, direction: row.direction, content: row.content,
    createdAt: new Date(row.created_at), metadata: objectJson(row.metadata), hidden: Boolean(row.hidden),
  }]);
  // Runtime event IDs are local to this projection. An exact raw timestamp
  // match can supply a stable saved-message reference instead.
  const rawIdsByTime = new Map<number, number | undefined>();
  for (const message of messages) {
    const time = message.createdAt.getTime();
    rawIdsByTime.set(time, rawIdsByTime.has(time) ? undefined : message.id);
  }
  const events = await rawMessagesToCanonicalEvents(messages, provider);
  const result: AuditEvent[] = [];
  for (const event of events) {
    if (event.subagentId !== null || !Number.isFinite(event.createdAt.getTime())) continue;
    const payload = event.payload;
    const base = { id: rawIdsByTime.get(event.createdAt.getTime()), created_at: event.createdAt.toISOString() };
    switch (event.eventType) {
      case 'user_message':
        result.push({ ...base, event_type: 'user_message' });
        break;
      case 'turn_ended':
        result.push({ ...base, event_type: 'turn_ended', usage_json: JSON.stringify(payload.cumulativeUsage) });
        break;
      case 'system_message':
        if (payload.systemType === 'error' || payload.systemType === 'permission_denied') {
          result.push({
            ...base, event_type: 'system_message',
            error_text: (event.searchableText ?? String(payload.systemType)).slice(0, 1200),
          });
        }
        break;
      case 'tool_call':
        if (payload.isError || payload.status === 'error' || (typeof payload.exitCode === 'number' && payload.exitCode !== 0)) {
          result.push({
            ...base, event_type: 'tool_call',
            tool_name: typeof payload.toolName === 'string' ? payload.toolName : undefined,
            exit_code: typeof payload.exitCode === 'number' ? payload.exitCode : undefined,
            error_text: typeof payload.result === 'string' ? payload.result.slice(0, 1200) : undefined,
            // Tool rows are stamped at call start, even on a later failure.
            error_at_ms: typeof payload.durationMs === 'number' && payload.durationMs >= 0
              ? event.createdAt.getTime() + payload.durationMs : null,
          });
        }
        break;
    }
  }
  // Native Codex sends turn/completed even when the usage field is absent.
  // Those messages still establish a recorded end boundary for older turns.
  if (provider === 'openai-codex') {
    for (const row of rows) {
      if (!row.content?.includes('turn/completed')) continue;
      const envelope = objectJson(row.content);
      if (envelope?.method !== 'turn/completed') continue;
      const params = envelope.params as { turn?: { status?: string } } | undefined;
      if (params?.turn?.status === 'completed') {
        result.push({ id: row.id, event_type: 'turn_ended', created_at: row.created_at });
      }
    }
  }
  return result.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}
