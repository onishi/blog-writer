-- Phase 1/2: per-article style features and named style clusters.

CREATE TABLE style_features (
  article_id  TEXT NOT NULL REFERENCES source_articles(id),
  extractor   TEXT NOT NULL,                  -- 'stats' | 'llm_traits'
  version     TEXT NOT NULL,                  -- feature / prompt version
  input_hash  TEXT NOT NULL,                  -- body hash (+ model for LLM): recompute on change
  metrics     TEXT NOT NULL DEFAULT '{}',     -- JSON
  traits      TEXT NOT NULL DEFAULT '{}',     -- JSON
  evidence    TEXT NOT NULL DEFAULT '[]',     -- JSON [{trait, quote, verified}]
  llm_call_id TEXT REFERENCES llm_calls(id),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (article_id, extractor, version)
);

CREATE TABLE cluster_runs (
  id          TEXT PRIMARY KEY,
  params      TEXT NOT NULL,                  -- JSON: k, seed, min_chars, feature columns
  k           INTEGER NOT NULL,
  silhouette  REAL,
  scores      TEXT NOT NULL DEFAULT '{}',     -- JSON: silhouette per candidate k
  status      TEXT NOT NULL,                  -- 'draft' | 'active' | 'retired'
  created_at  TEXT NOT NULL
);

CREATE TABLE style_clusters (
  run_id          TEXT NOT NULL REFERENCES cluster_runs(id),
  idx             INTEGER NOT NULL,
  label           TEXT,
  description     TEXT,
  traits          TEXT NOT NULL DEFAULT '[]', -- JSON list of short trait phrases
  centroid        TEXT NOT NULL,              -- JSON {feature: z-score}
  member_ids      TEXT NOT NULL,              -- JSON list of article IDs
  representative_ids TEXT NOT NULL,           -- JSON list, closest to the centroid first
  naming_call_id  TEXT REFERENCES llm_calls(id),
  PRIMARY KEY (run_id, idx)
);
