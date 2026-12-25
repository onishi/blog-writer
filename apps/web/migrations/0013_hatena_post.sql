-- はてなブログへの下書き投稿 (ADR 0023): where a completed article was sent as a draft. The edit
-- URL (AtomPub member URI) lets a later send update that draft instead of making another; the
-- public and preview URLs are shown to the author. Null: never sent.
ALTER TABLE drafts ADD COLUMN hatena_edit_url TEXT;
ALTER TABLE drafts ADD COLUMN hatena_url TEXT;
ALTER TABLE drafts ADD COLUMN hatena_preview_url TEXT;
ALTER TABLE drafts ADD COLUMN hatena_posted_at TEXT;
