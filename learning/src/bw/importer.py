"""Import a blog's articles into SQLite, idempotently. Adapters read the source; the rest is
shared (ADR 0005, 0021):

- Hatena Blog export (`import_hatena`): external_id is the entry BASENAME, falling back
  to a hash of title + date when the export has none.
- Markdown folder (`import_markdown`): external_id is the front matter slug, else the path.
- WordPress / note export, WXR (`import_wxr`): external_id is `wp:` + the post id.
- Article identity: (source, external_id).
- Same raw hash  -> skipped (no write at all).
- Changed raw    -> the previous raw body goes to source_article_versions (append-only),
                    the article row is updated in place, keeping its ID and its split.
- After importing, footers are re-detected across the source and every article of the
  source is re-normalized, so footer marks stay consistent as the corpus grows.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from . import hatena, markdown_source, wxr_source
from .ids import now, sha256, stable_id, ulid
from .normalize import (
    NORMALIZER_VERSION,
    apply_footers,
    detect_footers,
    html_to_segments,
    markdown_to_segments,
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


@dataclass
class Entry:
    """One article as an adapter reads it, before it is stored."""

    external_id: str
    title: str
    url: str | None
    date: str | None
    status: str  # 'publish' | 'draft'
    tags: list[str]
    body: str
    raw_format: str  # 'html' | 'markdown'


def _external_id(entry: hatena.MTEntry) -> str:
    return entry.basename or "h:" + sha256(f"{entry.title}\x1f{entry.date}")[:16]


def import_hatena(
    conn: sqlite3.Connection,
    path: str | Path,
    blog_url: str | None = None,
    name: str | None = None,
    footer_patterns: list[str] | None = None,
) -> ImportResult:
    """A Hatena Blog export (Movable Type format)."""
    text = Path(path).read_text(encoding="utf-8")

    def entries():
        for e in hatena.parse(text):
            yield (
                _external_id(e),
                lambda e=e: Entry(
                    external_id=_external_id(e),
                    title=e.title,
                    url=hatena.entry_url(blog_url, e.basename),
                    date=e.date,
                    status="publish" if e.status == "publish" else "draft",
                    tags=e.categories,
                    body=e.body + ("\n" + e.extended_body if e.extended_body else ""),
                    raw_format="html",
                ),
            )

    settings = {"footer_patterns": footer_patterns or []}
    source_id = ensure_source(
        conn, "hatena-mt", name or blog_url or Path(path).stem, blog_url, settings
    )
    return import_entries(conn, source_id, entries(), {"path": str(path)})


def import_markdown(
    conn: sqlite3.Connection,
    path: str | Path,
    blog_url: str | None = None,
    name: str | None = None,
    footer_patterns: list[str] | None = None,
    url_pattern: str | None = None,
) -> ImportResult:
    """A folder of Markdown files with optional front matter (see markdown_source)."""
    root = Path(path)
    if not root.is_dir():
        raise ValueError(f"{root} is not a folder of Markdown files")

    def entries():
        for f in markdown_source.files(root):
            key = f.relative_to(root).as_posix()
            yield key, lambda f=f: _from_markdown(markdown_source.parse_file(f, root, url_pattern))

    settings = {"footer_patterns": footer_patterns or [], "url_pattern": url_pattern}
    source_id = ensure_source(
        conn, "markdown", name or blog_url or root.resolve().name, blog_url, settings
    )
    return import_entries(conn, source_id, entries(), {"path": str(path)})


def import_wxr(
    conn: sqlite3.Connection,
    path: str | Path,
    blog_url: str | None = None,
    name: str | None = None,
    footer_patterns: list[str] | None = None,
) -> ImportResult:
    """A WordPress eXtended RSS export (WordPress, note); see wxr_source."""
    items = wxr_source.read(path)

    def entries():
        for key, fields, cats in items:
            if wxr_source.wanted(fields):
                yield key, lambda f=fields, c=cats: _from_wxr(wxr_source.to_entry(f, c))

    settings = {"footer_patterns": footer_patterns or []}
    source_id = ensure_source(conn, "wxr", name or blog_url or Path(path).stem, blog_url, settings)
    return import_entries(conn, source_id, entries(), {"path": str(path)})


def _from_wxr(e: wxr_source.WxrEntry) -> Entry:
    return Entry(e.external_id, e.title, e.url, e.date, e.status, e.tags, e.body, "html")


def _from_markdown(e: markdown_source.MarkdownEntry) -> Entry:
    return Entry(e.external_id, e.title, e.url, e.date, e.status, e.tags, e.body, "markdown")


def import_entries(
    conn: sqlite3.Connection,
    source_id: str,
    entries: Iterable[tuple[str, Callable[[], Entry]]],
    params: dict,
) -> ImportResult:
    """Store what an adapter read: (a key for failures, a function that reads the entry).

    Reading is deferred so that one broken file is listed as a failure and the rest go on.
    """
    result = ImportResult(source_id=source_id)
    job_id = ulid("job")
    ts = now()
    with conn:
        conn.execute(
            "INSERT INTO learning_jobs (id, type, status, params, created_at, updated_at)"
            " VALUES (?, 'import', 'running', ?, ?, ?)",
            (job_id, json.dumps({**params, "source_id": source_id}), ts, ts),
        )

    seen: dict[str, str] = {}
    for key, read in entries:
        try:
            entry = read()
            ext = entry.external_id
            if ext in seen:
                raise ValueError(f"same id {ext!r} as {seen[ext]}")
            seen[ext] = key
            raw_hash = sha256(entry.title + "\x1f" + entry.body)
            article_id = stable_id("art", source_id, ext)
            provenance = "human_published" if entry.status == "publish" else "human_draft"
            tags = json.dumps(entry.tags, ensure_ascii=False)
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
                        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            article_id,
                            source_id,
                            ext,
                            entry.title,
                            entry.url,
                            entry.date,
                            entry.status,
                            tags,
                            entry.raw_format,
                            entry.body,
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
                        " updated_at = ?, status = ?, tags = ?, raw_format = ?, raw_body = ?,"
                        " raw_hash = ?, provenance = ?, modified_at = ? WHERE id = ?",
                        (
                            entry.title,
                            entry.url,
                            entry.date,
                            now(),
                            entry.status,
                            tags,
                            entry.raw_format,
                            entry.body,
                            raw_hash,
                            provenance,
                            now(),
                            article_id,
                        ),
                    )
                    result.updated += 1
        except Exception as exc:  # keep going; failures are listed and stored
            result.failed.append((key, repr(exc)))
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO job_failures (job_id, item_key, error)"
                    " VALUES (?, ?, ?)",
                    (job_id, key, repr(exc)),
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
        "SELECT id, raw_format, raw_body FROM source_articles WHERE source_id = ? ORDER BY id",
        (source_id,),
    ).fetchall()
    segment = {"html": html_to_segments, "markdown": markdown_to_segments}
    segmented = {r["id"]: segment[r["raw_format"]](r["raw_body"]) for r in rows}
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
