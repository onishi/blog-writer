-- Phase 7 (ADR 0017, 2026-12-13): where an approved preference applies. NULL = everywhere.
-- mode: a writing mode (cluster index of the profile); era: one of the profile's eras
-- ('2011-2019', ...). The author sets them (`bw preference scope`); learning only suggests.
ALTER TABLE preferences ADD COLUMN mode INTEGER;
ALTER TABLE preferences ADD COLUMN era TEXT;
