CREATE TABLE ai_session_audit_turns (
  session_id TEXT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  error_kind TEXT,
  usage_json TEXT,
  PRIMARY KEY (session_id, started_at_ms)
);
