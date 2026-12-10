-- Blocks of a body the author locked against AI revision (Phase 6, ADR 0016). A lock names
-- the block by its text (blockKey), so it follows the block across versions while the text
-- stays the same; editing a locked block by hand releases it.
CREATE TABLE draft_locks (
  draft_id TEXT NOT NULL,
  block_key TEXT NOT NULL,
  actor TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (draft_id, block_key)
);
