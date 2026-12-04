-- Phase 2: style profiles, their rules, and checks on generated text.

CREATE TABLE style_profiles (
  id              TEXT PRIMARY KEY,
  version         INTEGER NOT NULL,             -- 1, 2, ... in build order
  parent_id       TEXT REFERENCES style_profiles(id),
  status          TEXT NOT NULL,                -- 'draft' | 'active' | 'retired'
  cluster_run_id  TEXT REFERENCES cluster_runs(id),
  body            TEXT NOT NULL,                -- JSON: eras, global, clusters, title, structure, feedback
  params          TEXT NOT NULL DEFAULT '{}',   -- JSON: versions, min_chars, model
  llm_call_id     TEXT REFERENCES llm_calls(id),
  created_at      TEXT NOT NULL
);

CREATE TABLE style_rules (
  id            TEXT PRIMARY KEY,
  profile_id    TEXT NOT NULL REFERENCES style_profiles(id),
  layer         TEXT NOT NULL,                  -- 'global' | 'cluster' | 'article' | 'feedback'
  scope         TEXT NOT NULL,                  -- 'body' | 'title' | 'structure' | 'cluster:N'
  era           TEXT,                           -- e.g. '2022-2026'; NULL = all eras
  text          TEXT NOT NULL,
  source        TEXT NOT NULL,                  -- 'stats' | 'llm'
  confidence    TEXT NOT NULL,                  -- 'high' | 'medium' | 'low'
  evidence      TEXT NOT NULL DEFAULT '[]',     -- JSON [{article_id, quote, verified}] or stats
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX style_rules_profile ON style_rules(profile_id);

ALTER TABLE generation_runs ADD COLUMN checks TEXT NOT NULL DEFAULT '{}';
