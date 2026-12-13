-- 本人らしさ (Phase 7-D): the author's 1–5 rating of a finished article, pulled as a 'rate'
-- feedback event. Null: not rated, taken back, or the article was un-completed or deleted.
ALTER TABLE feedback_drafts ADD COLUMN rating INTEGER;
ALTER TABLE feedback_drafts ADD COLUMN rating_note TEXT;
