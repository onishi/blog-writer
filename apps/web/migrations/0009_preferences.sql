-- Deciding preferences on the screen (Phase 7-C, ADR 0017, 2026-12-13). The candidates live in
-- the local learning database; the local side pushes a copy here (`bw sync-preferences`) and
-- pulls the author's decisions back, so nothing calls into the local machine.

-- The local side's candidates as last pushed: replaced whole on every push.
CREATE TABLE preference_candidates (
  id TEXT PRIMARY KEY,                  -- pref_<ULID> of the local database
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'disabled')),
  mode INTEGER,
  era TEXT,
  detail TEXT NOT NULL,                 -- JSON: drafts, explicit, conflicts, evidence, where
  created_at TEXT NOT NULL,
  pushed_at TEXT NOT NULL
);

-- The author's decisions on the screen, in order. The local side applies them and reports
-- back (applied_at, result: "ok" or why it could not).
CREATE TABLE preference_decisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,              -- pd_<ULID>
  preference_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('approve', 'reject', 'disable', 'enable', 'edit', 'scope')),
  text TEXT,                            -- approve / edit: the wording the author chose
  mode INTEGER,                         -- scope: null = every mode
  era TEXT,                             -- scope: null = every era
  replace INTEGER NOT NULL DEFAULT 0,   -- approve / enable: disable approved ones it conflicts with
  actor TEXT,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  result TEXT
);
CREATE INDEX preference_decisions_open ON preference_decisions (applied_at, seq);
