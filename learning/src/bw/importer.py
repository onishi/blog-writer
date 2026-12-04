"""Import a Hatena Blog export into SQLite, idempotently.

- Article identity: (source, external_id). external_id is the entry BASENAME, falling back
  to a hash of title + date when the export has none.
- Same raw hash  -> skipped (no write at all).
- Changed raw    -> the previous raw body goes to source_article_versions (append-only),
                    the article row is updated in place, keeping its ID and its split.
- After importing, footers are re-detected across the source and every article of the
  source is re-normalized, so footer marks stay consistent as the corpus grows.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path

from . import hatena
from .ids import now, sha256, stable_id, ulid
from .normalize import (
    NORMALIZER_VERSION,
    apply_footers,
    detect_footers,
    html_to_segments,
    own_text,
)


@dataclass
class ImportResult:
    source_id: str
    created: int = 0
    updated: int = 0
    unchanged: int = 0
    failed: list[tuple[str, str]] = field(default_factory=list)
    exact_duplicates: list[tuple[str, str]] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "source_id": self.source_id,
            "created": self.created,
            "updated": self.updated,
            "unchanged": self.unchanged,
            "failed": [{"external_id": k, "error": e} for k, e in self.failed],
            "exact_duplicates": [{"article": a, "same_as": b} for a, b in self.exact_duplicates],
        }


def ensure_source(
    conn: sqlite3.Connection, source_type: str, name: str, url: str | None, settings: dict
) -> str:
    source_id = stable_id("src", source_type, url or name)
    with conn:
        conn.execute(
            "INSERT INTO sources (id, type, name, url, import_settings, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(id) DO UPDATE SET import_settings = excluded.import_settings",
            (source_id, source_type, name, url, json.dumps(settings, ensure_ascii=False), now()),
        )
    return source_id


def _external_id(entry: hatena.MTEntry) -> str:
    return entry.basename or "h:" + sha256(f"{entry.title}\x1f{entry.date}")[:16]


def import_hatena(
    conn: sqlite3.Connection,
    path: str | Path,
    blog_url: str | None = None,
    name: str | None = None,
    footer_patterns: list[str] | None = None,
) -> ImportResult:
    text = Path(path).read_text(encoding="utf-8")
    entries = hatena.parse(text)
    settings = {"footer_patterns": footer_patterns or []}
    source_id = ensure_source(
        conn, "hatena-mt", name or blog_url or Path(path).stem, blog_url, settings
    )
    result = ImportResult(source_id=source_id)
    job_id = ulid("job")
    ts = now()
    with conn:
        conn.execute(
            "INSERT INTO learning_jobs (id, type, status, params, created_at, updated_at)"
            " VALUES (?, 'import', 'running', ?, ?, ?)",
            (job_id, json.dumps({"path": str(path), "source_id": source_id}), ts, ts),
        )

    for entry in entries:
        ext = _external_id(entry)
        try:
            body = entry.body + ("\n" + entry.extended_body if entry.extended_body else "")
            raw_hash = sha256(entry.title + "\x1f" + body)
            article_id = stable_id("art", source_id, ext)
            status = "publish" if entry.status == "publish" else "draft"
            provenance = "human_published" if status == "publish" else "human_draft"
            row = conn.execute(
                "SELECT raw_hash, raw_body, title FROM source_articles WHERE id = ?",
                (article_id,),
            ).fetchone()
            with conn:
                if row is None:
                    conn.execute(
                        "INSERT INTO source_articles (id, source_id, external_id, title, url,"
                        " published_at, status, tags, raw_format, raw_body, raw_hash,"
                        " provenance, created_at, modified_at)"
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'html', ?, ?, ?, ?, ?)",
                        (
                            article_id,
                            source_id,
                            ext,
                            entry.title,
                            hatena.entry_url(blog_url, entry.basename),
                            entry.date,
                            status,
                            json.dumps(entry.categories, ensure_ascii=False),
                            body,
                            raw_hash,
                            provenance,
                            now(),
                            now(),
                        ),
                    )
                    result.created += 1
                elif row["raw_hash"] == raw_hash:
                    result.unchanged += 1
                else:
                    conn.execute(
                        "INSERT INTO source_article_versions"
                        " (id, article_id, title, raw_body, raw_hash, replaced_at)"
                        " VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            ulid("ver"),
                            article_id,
                            row["title"],
                            row["raw_body"],
                            row["raw_hash"],
                            now(),
                        ),
                    )
                    conn.execute(
                        "UPDATE source_articles SET title = ?, url = ?, published_at = ?,"
                        " updated_at = ?, status = ?, tags = ?, raw_body = ?, raw_hash = ?,"
                        " provenance = ?, modified_at = ? WHERE id = ?",
                        (
                            entry.title,
                            hatena.entry_url(blog_url, entry.basename),
                            entry.date,
                            now(),
                            status,
                            json.dumps(entry.categories, ensure_ascii=False),
                            body,
                            raw_hash,
                            provenance,
                            now(),
                            article_id,
                        ),
                    )
                    result.updated += 1
        except Exception as exc:  # keep going; failures are listed and stored
            result.failed.append((ext, repr(exc)))
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO job_failures (job_id, item_key, error)"
                    " VALUES (?, ?, ?)",
                    (job_id, ext, repr(exc)),
                )

    stale = conn.execute(
        "SELECT COUNT(*) FROM source_articles WHERE source_id = ?"
        " AND (normalizer_version IS NULL OR normalizer_version != ?)",
        (source_id, NORMALIZER_VERSION),
    ).fetchone()[0]
    if result.created or result.updated or stale:
        renormalize_source(conn, source_id)
    result.exact_duplicates = find_exact_duplicates(conn, source_id)

    with conn:
        conn.execute(
            "UPDATE learning_jobs SET status = ?, progress = ?, updated_at = ? WHERE id = ?",
            (
                "partial" if result.failed else "succeeded",
                json.dumps(result.as_dict(), ensure_ascii=False),
                now(),
                job_id,
            ),
        )
    return result


def renormalize_source(conn: sqlite3.Connection, source_id: str) -> int:
    settings = json.loads(
        conn.execute("SELECT import_settings FROM sources WHERE id = ?", (source_id,)).fetchone()[0]
    )
    rows = conn.execute(
        "SELECT id, raw_body FROM source_articles WHERE source_id = ? ORDER BY id", (source_id,)
    ).fetchall()
    segmented = {r["id"]: html_to_segments(r["raw_body"]) for r in rows}
    footer_keys = detect_footers(list(segmented.values()))
    with conn:
        for article_id, segments in segmented.items():
            segments = apply_footers(segments, footer_keys, settings.get("footer_patterns", []))
            body = own_text(segments)
            conn.execute(
                "UPDATE source_articles SET segments = ?, normalized_body = ?, body_hash = ?,"
                " normalizer_version = ? WHERE id = ?",
                (
                    json.dumps(segments, ensure_ascii=False),
                    body,
                    sha256(body),
                    NORMALIZER_VERSION,
                    article_id,
                ),
            )
    return len(rows)


def find_exact_duplicates(conn: sqlite3.Connection, source_id: str) -> list[tuple[str, str]]:
    """Articles with an identical, non-empty normalized body (e.g. reposts).

    Reported, not removed. Articles with no own text (photo-only posts) are not duplicates.
    """
    rows = conn.execute(
        "SELECT id, body_hash FROM source_articles WHERE source_id = ? AND body_hash IS NOT NULL"
        " AND normalized_body != ''"
        " ORDER BY published_at, id",
        (source_id,),
    ).fetchall()
    first: dict[str, str] = {}
    dups = []
    for r in rows:
        if r["body_hash"] in first:
            dups.append((r["id"], first[r["body_hash"]]))
        else:
            first[r["body_hash"]] = r["id"]
    return dups
