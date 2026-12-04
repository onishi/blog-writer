-- Phase 0: sources, articles, data split, jobs, LLM calls, evaluation.

CREATE TABLE sources (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,              -- e.g. 'hatena-mt'
  name            TEXT NOT NULL,
  url             TEXT,
  import_settings TEXT NOT NULL DEFAULT '{}', -- JSON
  created_at      TEXT NOT NULL
);

CREATE TABLE source_articles (
  id                 TEXT PRIMARY KEY,         -- deterministic from (source_id, external_id)
  source_id          TEXT NOT NULL REFERENCES sources(id),
  external_id        TEXT NOT NULL,
  title              TEXT NOT NULL,
  url                TEXT,
  published_at       TEXT,
  updated_at         TEXT,
  status             TEXT NOT NULL,            -- 'publish' | 'draft'
  tags               TEXT NOT NULL DEFAULT '[]',
  raw_format         TEXT NOT NULL,            -- 'html'
  raw_body           TEXT NOT NULL,
  raw_hash           TEXT NOT NULL,
  segments           TEXT,                     -- JSON list of normalized segments
  normalized_body    TEXT,                     -- author's own text only
  body_hash          TEXT,                     -- hash of normalized_body
  normalizer_version TEXT,
  provenance         TEXT NOT NULL,            -- 'human_published' | 'human_draft' | ...
  near_dup_group     TEXT,
  split              TEXT,                     -- 'train' | 'validation' | 'test'
  split_version      TEXT,
  excluded           INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  modified_at        TEXT NOT NULL,
  UNIQUE (source_id, external_id),
  CHECK (split IS NULL OR split IN ('train', 'validation', 'test'))
);

CREATE INDEX idx_articles_split ON source_articles(split);
CREATE INDEX idx_articles_body_hash ON source_articles(body_hash);

-- Append-only history of raw bodies that were replaced by a re-import.
CREATE TABLE source_article_versions (
  id          TEXT PRIMARY KEY,
  article_id  TEXT NOT NULL REFERENCES source_articles(id),
  title       TEXT NOT NULL,
  raw_body    TEXT NOT NULL,
  raw_hash    TEXT NOT NULL,
  replaced_at TEXT NOT NULL
);

-- Articles that learning and search may use. Held-out splits never appear here.
CREATE VIEW learning_articles AS
  SELECT * FROM source_articles
  WHERE split = 'train' AND excluded = 0 AND status = 'publish';

CREATE TABLE learning_jobs (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,
  status     TEXT NOT NULL,                    -- 'running' | 'succeeded' | 'failed' | 'partial'
  params     TEXT NOT NULL DEFAULT '{}',
  progress   TEXT NOT NULL DEFAULT '{}',
  attempts   INTEGER NOT NULL DEFAULT 1,
  error      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE job_failures (
  job_id   TEXT NOT NULL REFERENCES learning_jobs(id),
  item_key TEXT NOT NULL,
  error    TEXT NOT NULL,
  PRIMARY KEY (job_id, item_key)
);

CREATE TABLE llm_calls (
  id             TEXT PRIMARY KEY,
  purpose        TEXT NOT NULL,
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  request_hash   TEXT NOT NULL,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  duration_ms    INTEGER,
  stop_reason    TEXT,
  created_at     TEXT NOT NULL
);

CREATE TABLE eval_datasets (
  id             TEXT PRIMARY KEY,             -- dataset version
  split          TEXT NOT NULL,
  split_version  TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model          TEXT NOT NULL,
  params         TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL
);

CREATE TABLE eval_tasks (
  id            TEXT PRIMARY KEY,
  dataset_id    TEXT NOT NULL REFERENCES eval_datasets(id),
  article_id    TEXT NOT NULL REFERENCES source_articles(id),
  brief         TEXT NOT NULL,                 -- JSON (see packages/schema/eval-task.schema.json)
  leakage_score REAL NOT NULL,
  flagged       INTEGER NOT NULL DEFAULT 0,
  llm_call_id   TEXT REFERENCES llm_calls(id),
  created_at    TEXT NOT NULL,
  UNIQUE (dataset_id, article_id)
);

CREATE TABLE generation_runs (
  id              TEXT PRIMARY KEY,
  target_type     TEXT NOT NULL,               -- 'eval_task'
  target_id       TEXT NOT NULL,
  condition       TEXT NOT NULL,               -- 'plain_llm' | later: 'rag_only', 'profile_rag'
  model           TEXT NOT NULL,
  prompt_version  TEXT NOT NULL,
  profile_version TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  input_hash      TEXT NOT NULL,
  output          TEXT NOT NULL,
  llm_call_id     TEXT REFERENCES llm_calls(id),
  created_at      TEXT NOT NULL,
  UNIQUE (target_type, target_id, condition, input_hash)
);

CREATE TABLE evaluation_runs (
  id                  TEXT PRIMARY KEY,
  dataset_id          TEXT NOT NULL REFERENCES eval_datasets(id),
  configuration       TEXT NOT NULL,           -- JSON
  metrics             TEXT NOT NULL,           -- JSON summary
  results             TEXT NOT NULL,           -- JSON per task
  created_at          TEXT NOT NULL
);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,                    -- JSON
  updated_at TEXT NOT NULL
);
