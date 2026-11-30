import { createHash } from 'node:crypto';
import { estimateTokensForString } from '@nimbalyst/runtime/ai/server/services/mcpTokenBudget';
import { rawMessagesToCanonicalEvents } from '@nimbalyst/runtime/ai/server/transcript/projectRawMessages';
import type { RawMessage } from '@nimbalyst/runtime/ai/server/transcript/TranscriptTransformer';
import type { AuditActivity, AuditEvent } from './sessionAudit';

function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function measure(kind: AuditActivity['kind'], text: string | null | undefined): AuditActivity {
  return {
    kind,
    estimatedTokens: text ? estimateTokensForString(text) : 0,
    fingerprint: text ? fingerprint(text) : undefined,
  };
}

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
      case 'user_message': {
        const text = event.searchableText;
        const automated = payload.inputType === 'system_message' || payload.promptActor === 'agent'
          || payload.promptActor === 'system' || text?.startsWith('[Child Session Update]');
        result.push({ ...base, event_type: 'user_message', activity: measure(automated ? 'coordination' : 'input', text) });
        break;
      }
      case 'assistant_message':
        if (event.searchableText?.trim()) {
          result.push({ ...base, event_type: 'assistant_message', activity: measure('assistant', event.searchableText) });
        }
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
      case 'tool_call': {
        // The Vibe transcript also keeps the actual MCP call. This is its host-owned question card.
        if (typeof event.providerToolCallId === 'string' && event.providerToolCallId.startsWith('vibe-input-')) break;
        const recorded = typeof payload.result === 'string' ? payload.result : undefined;
        const vibeResult = provider === 'mistral-vibe' && recorded?.startsWith('{') ? objectJson(recorded) : undefined;
        const output = typeof vibeResult?.result === 'string' ? vibeResult.result : recorded;
        // Vibe can report a completed tool call even when a command in the shell
        // produced a missing-path diagnostic. Only inspect the recorded stderr.
        const shell = provider === 'mistral-vibe' && output?.startsWith('{') ? objectJson(output) : undefined;
        const missingPath = typeof shell?.stdout === 'string' && typeof shell.stderr === 'string'
          && /^[\w./-]+: [^\r\n]*\bNo such file or directory\b/m.test(shell.stderr);
        const failed = Boolean(missingPath || payload.isError || payload.status === 'error'
          || (typeof payload.exitCode === 'number' && payload.exitCode !== 0));
        if (failed || payload.status === 'completed' || output !== undefined) {
          const tool = typeof payload.mcpTool === 'string' ? payload.mcpTool : payload.toolName;
          const wait = typeof tool === 'string' && /(?:^|[.:_])(?:wait|wait_agent)$/i.test(tool);
          result.push({
            ...base, event_type: 'tool_call',
            tool_name: typeof payload.toolName === 'string' ? payload.toolName : undefined,
            is_failure: failed,
            activity: {
              ...measure('tool', output),
              hasOutput: output !== undefined,
              callFingerprint: typeof tool === 'string'
                ? fingerprint(JSON.stringify([payload.mcpServer, tool, payload.arguments])) : undefined,
              isWait: wait,
            },
            exit_code: typeof payload.exitCode === 'number' ? payload.exitCode : undefined,
            error_text: missingPath ? 'No such file or directory' : failed ? output?.slice(0, 1200) : undefined,
            // Tool rows are stamped at call start, even on a later failure.
            error_at_ms: typeof payload.durationMs === 'number' && payload.durationMs >= 0
              ? event.createdAt.getTime() + payload.durationMs : null,
          });
        }
        break;
      }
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
