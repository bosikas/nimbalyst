-- ----------------------------------------------------------------------------
-- 0058_latest_user_prompt_index
--
-- The session list orders the Sessions view by each session's latest user
-- message (LAST_PROMPT_AT_SQL in services/PGLiteSessionStore.ts). One
-- `ORDER BY id DESC LIMIT 1` probe per session reads one entry of this
-- partial index and stops. The WHERE clause must repeat the index predicate
-- or the partial index stops being eligible.
--
-- PGLite mirror: worker.js, "Mirror of SQLite migration 0058".
-- ----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_ai_agent_messages_latest_user
  ON ai_agent_messages(session_id, id DESC)
  WHERE message_kind = 'user';
