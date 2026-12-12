-- Settings of the writing service (one author): the default format a body is copied in, and how
-- はてな記法 is written. One row per key, the value as JSON.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
