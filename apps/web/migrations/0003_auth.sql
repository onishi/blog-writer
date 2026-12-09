-- Wagaya ID login (ADR 0014). Ids are SHA-256 of the random values in the signed cookies.
CREATE TABLE auth_flows (
  id         TEXT PRIMARY KEY,
  verifier   TEXT NOT NULL, -- PKCE code verifier
  state      TEXT NOT NULL,
  nonce      TEXT NOT NULL,
  return_to  TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  iss        TEXT NOT NULL,
  sub        TEXT NOT NULL,
  email      TEXT,
  name       TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_expiry ON sessions (expires_at);
