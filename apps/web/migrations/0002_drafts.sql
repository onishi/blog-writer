-- Drafts written in stages: plan -> outline -> body (ROADMAP Phase 5-D, ADR 0012).
-- Nothing here is overwritten: a change of the brief bumps brief_rev, an edit adds a version,
-- approval moves a pointer, and what an upstream change leaves behind is shown as stale.
CREATE TABLE drafts (
  id TEXT PRIMARY KEY,                  -- dr_<ULID>
  brief TEXT NOT NULL,                  -- JSON: theme, purpose, audience, key_points, target_length
  options TEXT NOT NULL,                -- JSON: use_profile, mode, pinned [[article id, aspects]]
  brief_rev INTEGER NOT NULL DEFAULT 1, -- bumped when brief or options change
  artifact_id TEXT NOT NULL REFERENCES artifacts (id), -- fixed when the draft starts
  approved_plan_id TEXT,
  approved_outline_id TEXT,
  approved_body_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE draft_versions (
  id TEXT PRIMARY KEY,                  -- dv_<ULID>
  draft_id TEXT NOT NULL REFERENCES drafts (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('plan', 'outline', 'body')),
  status TEXT NOT NULL CHECK (status IN ('proposed', 'rejected')),
  content TEXT NOT NULL,                -- JSON (stages.ts: Plan, Outline, Body)
  brief_rev INTEGER NOT NULL,           -- the brief it was made for
  based_on TEXT,                        -- the approved upstream version (outline: plan, body: outline)
  parent_id TEXT,                       -- the version it was edited from
  generation_id TEXT,                   -- null for the author's edits
  actor TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX draft_versions_by_draft ON draft_versions (draft_id, kind, created_at);

-- every LLM call: what went in (by hash), with which artifact, model and references
CREATE TABLE generations (
  id TEXT PRIMARY KEY,                  -- gen_<ULID>
  draft_id TEXT NOT NULL REFERENCES drafts (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  refs TEXT NOT NULL,                   -- JSON: [{id, title, role, aspects}]
  cluster INTEGER,
  output TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  stop_reason TEXT,
  duration_ms INTEGER,
  error TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX generations_by_draft ON generations (draft_id, created_at);

CREATE TABLE draft_events (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts (id) ON DELETE CASCADE,
  action TEXT NOT NULL,                 -- create | brief | generate | edit | approve | reject
  version_id TEXT,
  actor TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX draft_events_by_draft ON draft_events (draft_id, created_at);
