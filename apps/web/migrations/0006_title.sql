-- The article's title as the author settles it in proofreading (Phase 6). Null: the approved
-- plan's title. Kept apart from the plan so that changing it does not make the outline and the
-- body stale.
ALTER TABLE drafts ADD COLUMN title TEXT;
