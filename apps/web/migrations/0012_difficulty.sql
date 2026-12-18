-- 題材の難しさ (Phase 7-D): how hard the subject was to write about, as the author judges it,
-- 1 (familiar) to 3 (hard: much to look up or think through). The proofreading burden is broken
-- down by it, next to length and writing mode. It is of the subject, not of the outcome, so it
-- stays when the article is un-completed. Null: not given.
ALTER TABLE drafts ADD COLUMN difficulty INTEGER CHECK (difficulty BETWEEN 1 AND 3);
