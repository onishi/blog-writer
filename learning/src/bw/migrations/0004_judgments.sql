-- Phase 2-D: LLM-as-judge results, one row per task and round (resumable).

CREATE TABLE judgments (
  id              TEXT PRIMARY KEY,
  dataset_id      TEXT NOT NULL REFERENCES eval_datasets(id),
  task_id         TEXT NOT NULL REFERENCES eval_tasks(id),
  round           INTEGER NOT NULL,              -- each round shows the candidates in another order
  rubric_version  TEXT NOT NULL,
  model           TEXT NOT NULL,
  input_hash      TEXT NOT NULL,                 -- changes when a generation or the rubric changes
  candidates      TEXT NOT NULL,                 -- JSON [{label, condition, generation_id}]
  output          TEXT NOT NULL,                 -- JSON as returned, labels mapped to conditions
  llm_call_id     TEXT REFERENCES llm_calls(id),
  created_at      TEXT NOT NULL,
  UNIQUE (task_id, round, input_hash)
);
