export interface AuditTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export function turnTokenUsage(
  before: Partial<AuditTokenUsage> | undefined,
  after: Partial<AuditTokenUsage>,
): AuditTokenUsage | undefined {
  const delta = (key: keyof AuditTokenUsage) => (after[key] ?? 0) - (before?.[key] ?? 0);
  const usage = {
    inputTokens: delta('inputTokens'),
    outputTokens: delta('outputTokens'),
    cacheReadInputTokens: delta('cacheReadInputTokens'),
    cacheCreationInputTokens: delta('cacheCreationInputTokens'),
  };
  const values = Object.values(usage);
  return values.some(value => value > 0) && values.every(value => Number.isSafeInteger(value) && value >= 0)
    ? usage
    : undefined;
}

// Keep storage and reports free of error text, arguments, URLs, and paths.
export function classifySessionAuditError(message: string): string {
  if (/enoent|no such file or directory|worktree.{0,80}(missing|does not exist|has no checkout path)|project folder.{0,80}no longer exists|attachment was not found:/i.test(message)) return 'missing_path';
  if (/eacces|eperm|permission denied/i.test(message)) return 'permission_denied';
  if (/enospc|no space left on device/i.test(message)) return 'disk_full';
  if (/mcp_transport_failed|mcp server.{0,120}failed to connect/i.test(message)) return 'mcp_connection';
  if (/session resume mismatch/i.test(message)) return 'resume_mismatch';
  if (/context.{0,30}(too (long|large)|limit|window exceeded)|maximum context length/i.test(message)) return 'context_limit';
  if (/rate limit|too many requests|usage limit|\b429\b/i.test(message)) return 'rate_limit';
  if (/api key|unauthori[sz]ed|authentication|\b401\b/i.test(message)) return 'authentication';
  if (/timeout|timed out|etimedout|time budget of \d+\s*ms/i.test(message)) return 'timeout';
  if (/econnrefused|econnreset|network error|fetch failed/i.test(message)) return 'connection';
  if (/stream closed|subprocess.{0,50}(exited|crashed)|broken pipe/i.test(message)) return 'provider_exit';
  return 'unclassified';
}

export interface AuditTurnMetrics {
  sessionId: string;
  provider: string;
  model?: string;
  startedAt: number;
  finishedAt: number;
  usage?: AuditTokenUsage;
  errorKind?: string;
}

export async function recordSessionAuditTurn(turn: AuditTurnMetrics): Promise<void> {
  const { getDatabase } = await import('../../database/initialize');
  await getDatabase().query(
    `INSERT INTO ai_session_audit_turns (
       session_id, started_at_ms, finished_at_ms, provider, model, error_kind, usage_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (session_id, started_at_ms) DO NOTHING`,
    [turn.sessionId, turn.startedAt, turn.finishedAt, turn.provider, turn.model ?? null,
      turn.errorKind ?? null, turn.usage ? JSON.stringify(turn.usage) : null],
  );
}
