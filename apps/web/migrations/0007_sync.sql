-- Feedback for learning, as a log the local side pulls (Phase 7-A, ADR 0017). Each row is one
-- change to what learning may use: a draft completed (with its feedback snapshot), un-completed,
-- excluded from or included in learning, or deleted. seq only grows, so a cursor resumes a pull;
-- id lets the local side drop a row it already has.
CREATE TABLE feedback_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,              -- fe_<ULID>
  draft_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('complete', 'uncomplete', 'exclude', 'include', 'delete')),
  payload TEXT,                         -- JSON (feedback-1 with metrics) for complete; null otherwise, or once deleted
  created_at TEXT NOT NULL
);
CREATE INDEX feedback_log_by_draft ON feedback_log (draft_id);

-- What the local side last acknowledged (one row): rows after `cursor` are not yet pulled.
CREATE TABLE sync_state (
  name TEXT PRIMARY KEY,
  cursor INTEGER NOT NULL,
  pulled_at TEXT,
  acked_at TEXT
);

ALTER TABLE drafts ADD COLUMN learning_excluded INTEGER NOT NULL DEFAULT 0;
