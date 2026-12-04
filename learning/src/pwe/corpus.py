"""The only sanctioned way to read articles for learning, search and evaluation.

- `learning_articles` reads the `learning_articles` view: train split, published, not
  excluded. Extraction, profiles and search (Phase 1+) must use this.
- `held_out_articles` is for evaluation only. The test split requires `allow_test=True`,
  which only release checks may pass (Phase 3); every test-split read is logged.
"""

from __future__ import annotations

import json
import sqlite3

from .ids import now, ulid


class HeldOutAccessError(PermissionError):
    pass


def learning_articles(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    return conn.execute("SELECT * FROM learning_articles ORDER BY published_at, id").fetchall()


def held_out_articles(
    conn: sqlite3.Connection, split: str, *, purpose: str, allow_test: bool = False
) -> list[sqlite3.Row]:
    if split not in ("validation", "test"):
        raise ValueError(f"held-out split must be validation or test, not {split!r}")
    if split == "test":
        if not allow_test:
            raise HeldOutAccessError(
                "the test split is reserved for release checks; use validation"
            )
        ts = now()
        with conn:
            conn.execute(
                "INSERT INTO learning_jobs (id, type, status, params, created_at, updated_at)"
                " VALUES (?, 'test_split_access', 'succeeded', ?, ?, ?)",
                (ulid("job"), json.dumps({"purpose": purpose}), ts, ts),
            )
    return conn.execute(
        "SELECT * FROM source_articles WHERE split = ? AND excluded = 0 AND status = 'publish'"
        " ORDER BY published_at, id",
        (split,),
    ).fetchall()
