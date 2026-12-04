"""SQLite connection and migrations."""

from __future__ import annotations

import sqlite3
from importlib import resources
from pathlib import Path

from .ids import now


def connect(path: str | Path) -> sqlite3.Connection:
    path = Path(path)
    if str(path) != ":memory:":
        path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    migrate(conn)
    return conn


def _migration_files() -> list[tuple[int, str, str]]:
    files = []
    for entry in resources.files("pwe.migrations").iterdir():
        name = entry.name
        if name.endswith(".sql") and name[:4].isdigit():
            files.append((int(name[:4]), name, entry.read_text(encoding="utf-8")))
    return sorted(files)


def migrate(conn: sqlite3.Connection) -> list[str]:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        " version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)"
    )
    applied = {r[0] for r in conn.execute("SELECT version FROM schema_migrations")}
    done = []
    for version, name, sql in _migration_files():
        if version in applied:
            continue
        # One transaction per migration: the schema change and its record land together.
        record = (
            "INSERT INTO schema_migrations (version, name, applied_at) "
            f"VALUES ({version}, '{name}', '{now()}');"
        )
        try:
            conn.executescript("BEGIN;\n" + sql + "\n" + record + "\nCOMMIT;")
        except sqlite3.Error:
            conn.rollback()
            raise
        done.append(name)
    return done
