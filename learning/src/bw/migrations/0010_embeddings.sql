-- Semantic search (Phase 1 / 5-C, ADR 0024): an embedding per train article, and the queries'
-- embeddings, so a rerun finds the same references without asking the model again. `spec`
-- names the model, dimensions and preprocessing together (embedding.SPEC); a vector made under
-- another spec is never compared with this one's.
CREATE TABLE article_embeddings (
  article_id TEXT NOT NULL,
  spec TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  vector TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (article_id, spec)
);

CREATE TABLE query_embeddings (
  spec TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  vector TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (spec, query_hash)
);
