-- 「本人らしさ」(Phase 7-D): how much the finished article reads like the author, 1–5, as the
-- author rates it on the finish page. Aggregated per artifact on the evaluation screen, next to
-- the blind evaluation made locally. Null: not rated.
ALTER TABLE drafts ADD COLUMN rating INTEGER CHECK (rating BETWEEN 1 AND 5);
ALTER TABLE drafts ADD COLUMN rating_note TEXT;
ALTER TABLE drafts ADD COLUMN rated_at TEXT;

-- The rating goes to the local side through the feedback log, as a 'rate' row (payload: score,
-- note, artifact; null when taken back). SQLite cannot change a CHECK, so the table is rebuilt
-- with its rows and their seq kept: cursors already handed out stay valid.
CREATE TABLE feedback_log_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  draft_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('complete', 'uncomplete', 'exclude', 'include', 'delete', 'rate')),
  payload TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO feedback_log_new (seq, id, draft_id, type, payload, created_at)
  SELECT seq, id, draft_id, type, payload, created_at FROM feedback_log ORDER BY seq;
DROP TABLE feedback_log;
ALTER TABLE feedback_log_new RENAME TO feedback_log;
CREATE INDEX feedback_log_by_draft ON feedback_log (draft_id);
