-- Rounds of the local side's scheduled loop (`bw cycle`, Phase 9, ADR 0019), so the dashboard
-- can say when it last ran and whether it worked. Only counts and a short error, no article
-- text. The newest rows are kept (see sync.ts KEEP_RUNS).
CREATE TABLE sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  steps TEXT NOT NULL,                  -- JSON: {pull|learn|screen: {ok, counts…, error?}}
  pending_preferences INTEGER,
  received_at TEXT NOT NULL
);
