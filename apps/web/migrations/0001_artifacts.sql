-- Artifact registry (ROADMAP Phase 5-B, ADR 0011).
-- Files live in R2 under artifacts/<id>/; a row says what became of them.
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,                  -- wm_<24 hex>, from the content (ADR 0009)
  status TEXT NOT NULL CHECK (status IN ('uploading', 'rejected', 'staged', 'active', 'retired')),
  schema_version TEXT,
  profile_id TEXT,
  manifest TEXT,                        -- JSON, once verified
  errors TEXT,                          -- JSON list, when rejected
  created_at TEXT NOT NULL,
  registered_at TEXT,
  activated_at TEXT
);
-- at most one active artifact, whatever the order of concurrent requests
CREATE UNIQUE INDEX artifacts_one_active ON artifacts (status) WHERE status = 'active';

CREATE TABLE artifact_events (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts (id),
  action TEXT NOT NULL,                 -- upload | register | reject | activate | rollback
  from_status TEXT,
  to_status TEXT,
  replaced_id TEXT,                     -- the artifact that was active before (activate, rollback)
  actor TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX artifact_events_by_artifact ON artifact_events (artifact_id, created_at);
