"""Read a folder of Markdown articles (Zenn, Qiita CLI, Hugo, Jekyll, Obsidian and the like).

Each `.md` / `.markdown` file is one article. An optional front matter at the top, YAML between
`---` lines or TOML between `+++` lines, gives the title, date, tags and whether it is a draft.
Only the simple forms blogs use are read (scalars, inline lists, `- item` lists): no dependency
on a YAML library. What is missing is taken from the file:

- title: front matter `title`, else a leading `# heading` (dropped from the body), else the
  file name.
- date: `date`, `published_at`, `pubDate`, `created_at`, ... else a Jekyll-style
  `YYYY-MM-DD-` file name prefix, else none.
- draft: `draft: true`, `published: false` (Zenn, Hugo) or `private: true` (Qiita).
- id: front matter `slug`, else the path in the folder without its extension.

Hidden files and folders, `node_modules`, files starting with `_` and README files are skipped.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

SUFFIXES = (".md", ".markdown")
DATE_KEYS = ("date", "published_at", "publishdate", "pubdate", "created_at", "created")
TAG_KEYS = ("tags", "topics", "categories", "category")
SKIP_DIRS = {"node_modules"}


@dataclass
class MarkdownEntry:
    external_id: str
    slug: str
    title: str
    date: str | None
    status: str  # 'publish' | 'draft'
    tags: list[str] = field(default_factory=list)
    body: str = ""
    url: str | None = None


class ParseError(ValueError):
    pass


def _scalar(value: str):
    v = value.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    if v.lower() in ("true", "yes"):
        return True
    if v.lower() in ("false", "no"):
        return False
    if v in ("", "~", "null"):
        return None
    return v


def _inline_list(value: str) -> list[str]:
    inner = value.strip()[1:-1]
    items = re.findall(r"\s*(\"[^\"]*\"|'[^']*'|[^,]+)", inner)
    return [str(v) for x in items if (v := _scalar(x)) not in (None, "")]


def parse_front_matter(text: str) -> tuple[dict, str]:
    """(fields, the rest of the text). Keys are lower-cased; unknown forms are ignored."""
    text = text.lstrip("﻿")
    m = re.match(r"(---|\+\+\+)[ \t]*\n(.*?)\n\1[ \t]*(?:\n|$)", text, re.S)
    if not m:
        return {}, text
    toml = m.group(1) == "+++"
    fields: dict = {}
    last: str | None = None
    for line in m.group(2).split("\n"):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        item = re.match(r"\s*-\s+(.*)$", line)
        if item and last is not None and not toml:
            if not isinstance(fields.get(last), list):
                fields[last] = []
            if (v := _scalar(item.group(1))) is not None:
                fields[last].append(str(v))
            continue
        kv = re.match(r"([A-Za-z_][\w-]*)\s*" + ("=" if toml else ":") + r"\s*(.*)$", line)
        if not kv or line[0].isspace():
            continue  # nested maps: not used by the fields we read
        last = kv.group(1).lower()
        raw = kv.group(2).strip()
        fields[last] = (
            _inline_list(raw) if raw.startswith("[") and raw.endswith("]") else _scalar(raw)
        )
    return fields, text[m.end() :]


def _date(value) -> str | None:
    if value is None or value is True or value is False:
        return None
    v = str(value).strip()
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00")).isoformat()
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M", "%Y/%m/%d"):
        try:
            return datetime.strptime(v, fmt).isoformat()
        except ValueError:
            continue
    m = re.match(r"(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}:?\d{2})?", v)
    if m:  # e.g. Jekyll "2020-01-02 10:00:00 +0900"
        zone = m.group(3) or ""
        if zone and ":" not in zone:
            zone = zone[:3] + ":" + zone[3:]
        return datetime.fromisoformat(f"{m.group(1)}T{m.group(2)}{zone}").isoformat()
    raise ParseError(f"unrecognized date: {v!r}")


def _tags(fields: dict) -> list[str]:
    out: list[str] = []
    for k in TAG_KEYS:
        v = fields.get(k)
        vs = v if isinstance(v, list) else re.split(r"[\s,]+", v) if isinstance(v, str) else []
        out += [t for t in vs if t and t not in out]
    return out


def parse_file(path: Path, root: Path, url_pattern: str | None = None) -> MarkdownEntry:
    text = path.read_text(encoding="utf-8").replace("\r\n", "\n").replace("\r", "\n")
    fields, body = parse_front_matter(text)
    rel = path.relative_to(root).with_suffix("").as_posix()
    slug = str(fields.get("slug") or path.stem)

    title = fields.get("title")
    h1 = re.match(r"\s*#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\n|$)", body)
    if h1 and (not title or h1.group(1).strip() == str(title).strip()):
        title = title or h1.group(1).strip()
        body = body[h1.end() :]  # the title is not part of the body, as in the Hatena export
    title = str(title).strip() if title else path.stem

    when = next((fields[k] for k in DATE_KEYS if fields.get(k) not in (None, "")), None)
    if when is None and (m := re.match(r"(\d{4}-\d{2}-\d{2})-", path.name)):
        when = m.group(1)

    draft = (
        fields.get("draft") is True
        or fields.get("published") is False
        or fields.get("private") is True
    )
    url = fields.get("url") or fields.get("permalink")
    if not (isinstance(url, str) and url.startswith(("http://", "https://"))):
        url = url_pattern.replace("{slug}", slug).replace("{path}", rel) if url_pattern else None
    return MarkdownEntry(
        external_id=f"md:{fields['slug']}" if fields.get("slug") else f"md:{rel}",
        slug=slug,
        title=title,
        date=_date(when),
        status="draft" if draft else "publish",
        tags=_tags(fields),
        body=body.strip("\n") + "\n",
        url=url,
    )


def files(root: Path) -> list[Path]:
    """The article files under root, in a stable order."""
    out = []
    for p in sorted(root.rglob("*")):
        parts = p.relative_to(root).parts
        if any(x.startswith(".") or x in SKIP_DIRS for x in parts):
            continue
        if p.is_file() and p.suffix.lower() in SUFFIXES:
            if p.name.startswith("_") or p.stem.lower() == "readme":
                continue
            out.append(p)
    return out
