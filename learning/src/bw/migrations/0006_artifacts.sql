-- Phase 4: registry of exported writing-model artifacts. The id is the hash of the content;
-- files_sha256 lets a second export with the same id but other content be refused.

CREATE TABLE artifacts (
  id              TEXT PRIMARY KEY,               -- wm_<24 hex>
  parent_id       TEXT,                           -- the artifact exported before it
  profile_id      TEXT NOT NULL REFERENCES style_profiles(id),
  schema_version  TEXT NOT NULL,
  path            TEXT NOT NULL,
  files_sha256    TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
