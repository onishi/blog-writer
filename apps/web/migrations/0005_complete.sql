-- 「完成」(Phase 6): the body version the author finished the article with. The draft's feedback
-- (versions, revisions, instructions, approvals) is exported as of this point for learning.
ALTER TABLE drafts ADD COLUMN completed_body_id TEXT;
ALTER TABLE drafts ADD COLUMN completed_at TEXT;
