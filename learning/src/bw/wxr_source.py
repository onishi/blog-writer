"""Read a WordPress eXtended RSS export (WXR): WordPress's "Tools > Export" and note's export.

The file is RSS 2.0 with WordPress fields. Each `<item>` whose `wp:post_type` is `post` (or
missing, as some exporters leave it out) is one article. Pages, attachments, menu items and the
like are skipped, and so are `trash`, `auto-draft` and `inherit` items. Namespaces are matched
by their stem, so WXR 1.0, 1.1 and 1.2 are all read.

- id: `wp:post_id`, else the `guid`, else the link.
- title: `title`. date: `wp:post_date` (local time as written), else `pubDate`.
- status: `publish` is published; `draft`, `pending`, `private` and `future` are drafts
  (stored, never learned from).
- tags: `<category domain="category">` and `domain="post_tag"`, without "Uncategorized".
- body: `content:encoded`, HTML. The classic editor stores paragraphs as blank-line-separated
  text without `<p>`; the HTML segmenter already splits on blank lines. Block editor comments
  (`<!-- wp:paragraph -->`) are dropped by the HTML parser.

Files with a DOCTYPE are refused: an export never has one, and it is how entity tricks start.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import datetime
from email.utils import parsedate_to_datetime
from pathlib import Path

POST_TYPES = {"post"}
SKIP_STATUSES = {"trash", "auto-draft", "inherit"}
PUBLISHED = {"publish"}
UNCATEGORIZED = {"uncategorized", "未分類"}


class ParseError(ValueError):
    pass


@dataclass
class WxrEntry:
    external_id: str
    title: str
    url: str | None
    date: str | None
    status: str  # 'publish' | 'draft'
    tags: list[str] = field(default_factory=list)
    body: str = ""


def looks_like_wxr(path: str | Path) -> bool:
    p = Path(path)
    if not p.is_file():
        return False
    with p.open("rb") as f:
        head = f.read(8192).decode("utf-8", errors="ignore")
    return "wordpress.org/export/" in head


def _local(tag: str) -> tuple[str, str]:
    """(namespace kind, local name). Kinds: wp, excerpt, content, dc, '' for none."""
    if tag.startswith("{"):
        ns, name = tag[1:].split("}", 1)
        if "wordpress.org/export/" in ns:
            return ("excerpt" if ns.rstrip("/").endswith("excerpt") else "wp"), name
        if "purl.org/rss/1.0/modules/content" in ns:
            return "content", name
        if "purl.org/dc/elements" in ns:
            return "dc", name
        return "other", name
    return "", tag


def _date(post_date: str | None, pub_date: str | None) -> str | None:
    v = (post_date or "").strip()
    if v.startswith("0000"):  # an undated draft; its pubDate is a placeholder in year -0001
        return None
    if v:
        try:
            return datetime.strptime(v, "%Y-%m-%d %H:%M:%S").isoformat()
        except ValueError as exc:
            raise ParseError(f"unrecognized wp:post_date: {v!r}") from exc
    v = (pub_date or "").strip()
    if v:
        try:
            return parsedate_to_datetime(v).isoformat()
        except (TypeError, ValueError) as exc:
            raise ParseError(f"unrecognized pubDate: {v!r}") from exc
    return None


def _item(el: ET.Element) -> tuple[dict, list[tuple[str, str]]]:
    fields: dict[str, str] = {}
    cats: list[tuple[str, str]] = []
    for child in el:
        kind, name = _local(child.tag)
        text = child.text or ""
        if kind == "" and name == "category":
            cats.append((child.get("domain") or "category", text.strip()))
        elif kind in ("", "wp", "content", "dc"):
            fields[f"{kind}:{name}" if kind else name] = text
    return fields, cats


def read(path: str | Path) -> list[tuple[str, dict, list[tuple[str, str]]]]:
    """Every <item> as (a key for failures, its fields, its categories), in file order."""
    data = Path(path).read_bytes()
    if re.search(rb"<!DOCTYPE|<!ENTITY", data[:65536], re.I):
        raise ParseError("refusing a file with a DOCTYPE or entities: a WXR export has none")
    try:
        root = ET.fromstring(data)
    except ET.ParseError as exc:
        raise ParseError(f"not well-formed XML: {exc}") from exc
    channel = root.find("channel")
    if root.tag != "rss" or channel is None:
        raise ParseError("not an RSS file (no <rss><channel>)")
    out = []
    for i, item in enumerate(channel.iter("item"), 1):
        fields, cats = _item(item)
        key = fields.get("wp:post_id") or fields.get("link") or f"item {i}"
        out.append((key.strip(), fields, cats))
    return out


def wanted(fields: dict) -> bool:
    post_type = (fields.get("wp:post_type") or "post").strip()
    status = (fields.get("wp:status") or "publish").strip()
    return post_type in POST_TYPES and status not in SKIP_STATUSES


def to_entry(fields: dict, cats: list[tuple[str, str]]) -> WxrEntry:
    post_id = (fields.get("wp:post_id") or "").strip()
    link = (fields.get("link") or "").strip() or None
    guid = (fields.get("guid") or "").strip()
    ident = post_id or guid or link
    if not ident:
        raise ParseError("an item without wp:post_id, guid or link")
    status = (fields.get("wp:status") or "publish").strip()
    tags: list[str] = []
    for domain, name in cats:
        if domain in ("category", "post_tag") and name and name.lower() not in UNCATEGORIZED:
            if name not in tags:
                tags.append(name)
    return WxrEntry(
        external_id="wp:" + ident,
        title=(fields.get("title") or "").strip(),
        url=link if link and re.match(r"https?://", link) else None,
        date=_date(fields.get("wp:post_date"), fields.get("pubDate")),
        status="publish" if status in PUBLISHED else "draft",
        tags=tags,
        body=fields.get("content:encoded") or "",
    )
