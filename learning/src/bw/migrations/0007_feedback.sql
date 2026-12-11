-- Phase 7 (ADR 0017): feedback pulled from the writing service, and the preferences learned
-- from it. Nothing here is AI output taken as truth: a draft's "after" text is the body the
-- author approved and completed.

-- Rows of the service's feedback log as received; id dedupes a retried pull.
CREATE TABLE feedback_events (
  id         TEXT PRIMARY KEY,                    -- fe_<ULID> from the service
  seq        INTEGER NOT NULL UNIQUE,
  draft_id   TEXT NOT NULL,
  type       TEXT NOT NULL,                       -- complete | uncomplete | exclude | include | delete
  created_at TEXT NOT NULL,
  pulled_at  TEXT NOT NULL
);

-- Where each draft stands for learning, from the events in order.
CREATE TABLE feedback_drafts (
  draft_id          TEXT PRIMARY KEY,
  completed         INTEGER NOT NULL DEFAULT 0,
  excluded          INTEGER NOT NULL DEFAULT 0,
  deleted           INTEGER NOT NULL DEFAULT 0,
  complete_event_id TEXT,                         -- the latest complete event
  payload           TEXT,                         -- its snapshot (feedback-1); null once deleted
  payload_hash      TEXT,
  updated_at        TEXT NOT NULL
);

-- Cursor of the pull, saved in the same transaction as the rows.
CREATE TABLE sync_cursors (
  name       TEXT PRIMARY KEY,
  cursor     INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- What the model read out of one draft's snapshot (cached by the snapshot's hash).
CREATE TABLE feedback_extractions (
  draft_id       TEXT NOT NULL,
  payload_hash   TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  llm_call_id    TEXT,
  items          TEXT NOT NULL,                   -- JSON: as the model gave them
  kept           TEXT NOT NULL,                   -- JSON: after the filters, with why others were dropped
  created_at     TEXT NOT NULL,
  PRIMARY KEY (draft_id, payload_hash, prompt_version)
);

-- Drafts whose items are merged into the candidates, at which snapshot.
CREATE TABLE feedback_learned (
  draft_id     TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  learned_at   TEXT NOT NULL
);

-- Preference candidates, across articles. Only approved ones go into an artifact.
CREATE TABLE preferences (
  id          TEXT PRIMARY KEY,                   -- pref_<ULID>
  kind        TEXT NOT NULL,                      -- vocabulary | verbosity | structure | linebreak | notation | title | other
  text        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'disabled')),
  note        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Why a candidate exists: a pair from one draft. origin: explicit (the author's instruction)
-- or inferred (read from the edits).
CREATE TABLE preference_evidence (
  preference_id TEXT NOT NULL REFERENCES preferences(id) ON DELETE CASCADE,
  draft_id      TEXT NOT NULL,
  origin        TEXT NOT NULL CHECK (origin IN ('explicit', 'inferred')),
  before_text   TEXT,
  after_text    TEXT,
  instruction   TEXT,
  reason        TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX preference_evidence_by_pref ON preference_evidence (preference_id);
CREATE INDEX preference_evidence_by_draft ON preference_evidence (draft_id);

-- Pairs the model saw as contradicting each other (a < b).
CREATE TABLE preference_conflicts (
  a TEXT NOT NULL REFERENCES preferences(id) ON DELETE CASCADE,
  b TEXT NOT NULL REFERENCES preferences(id) ON DELETE CASCADE,
  PRIMARY KEY (a, b)
);

-- Every change of a candidate, for review and rollback.
CREATE TABLE preference_events (
  id            TEXT PRIMARY KEY,
  preference_id TEXT NOT NULL,
  action        TEXT NOT NULL,                    -- create | evidence | approve | reject | disable | enable | edit | orphan
  before_text   TEXT,
  after_text    TEXT,
  note          TEXT,
  created_at    TEXT NOT NULL
);
