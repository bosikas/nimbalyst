/**
 * Latest user message time for the session aliased `s`. The Sessions list
 * orders by it. The WHERE repeats the predicate of
 * idx_ai_agent_messages_latest_user (migration 0058), so each probe reads one
 * index entry.
 */
export const LAST_PROMPT_AT_SQL = `(SELECT m.created_at FROM ai_agent_messages m
  WHERE m.session_id = s.id AND m.message_kind = 'user' ORDER BY m.id DESC LIMIT 1)`;
