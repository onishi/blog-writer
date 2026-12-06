-- Phase 3: profile lifecycle. A new profile starts as a draft; a comparison against the
-- active profile on the fixed eval sets stages it; only a staged profile that did not get
-- worse is promoted. Every status change is an event, so a rollback knows what to restore.

CREATE TABLE profile_comparisons (
  id            TEXT PRIMARY KEY,
  candidate_id  TEXT NOT NULL REFERENCES style_profiles(id),
  baseline_id   TEXT NOT NULL REFERENCES style_profiles(id),
  datasets      TEXT NOT NULL,                  -- JSON [dataset_id]
  config        TEXT NOT NULL,                  -- JSON: thresholds, rounds, versions
  metrics       TEXT NOT NULL,                  -- JSON: per dataset and pooled
  verdict       TEXT NOT NULL,                  -- 'better' | 'same' | 'worse' | 'incomplete'
  reasons       TEXT NOT NULL DEFAULT '[]',     -- JSON [text]
  created_at    TEXT NOT NULL
);
CREATE INDEX profile_comparisons_pair ON profile_comparisons(candidate_id, baseline_id);

CREATE TABLE profile_events (
  id             TEXT PRIMARY KEY,
  profile_id     TEXT NOT NULL REFERENCES style_profiles(id),
  action         TEXT NOT NULL,                 -- 'build' | 'derive' | 'stage' | 'promote' | 'retire' | 'rollback'
  from_status    TEXT,
  to_status      TEXT NOT NULL,
  comparison_id  TEXT REFERENCES profile_comparisons(id),
  replaced_id    TEXT REFERENCES style_profiles(id),  -- the profile that was active before
  note           TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL
);
CREATE INDEX profile_events_profile ON profile_events(profile_id);
