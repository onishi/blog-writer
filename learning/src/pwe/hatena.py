"""Parser for the Hatena Blog export (Movable Type import/export format).

An export is a sequence of entries separated by a line of eight dashes. Each entry has a
header of `KEY: value` lines, then sections (`BODY:`, `EXTENDED BODY:`, `EXCERPT:`,
`KEYWORDS:`, `COMMENT:`) each closed by a line of five dashes. Hatena writes bodies as HTML.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime

ENTRY_SEP = "--------"
SECTION_SEP = "-----"
SECTION_NAMES = ("BODY", "EXTENDED BODY", "EXCERPT", "KEYWORDS", "COMMENT")


@dataclass
class MTEntry:
    title: str
    basename: str | None
    status: str
    date: str | None  # ISO 8601, local time as written in the export
    categories: list[str] = field(default_factory=list)
    body: str = ""
    extended_body: str = ""
    image: str | None = None


class ParseError(ValueError):
    pass


def _parse_date(value: str) -> str:
    for fmt in ("%m/%d/%Y %H:%M:%S", "%m/%d/%Y %I:%M:%S %p"):
        try:
            return datetime.strptime(value.strip(), fmt).isoformat()
        except ValueError:
            continue
    raise ParseError(f"unrecognized DATE: {value!r}")


def _parse_entry(block: str, index: int) -> MTEntry:
    lines = block.split("\n")
    header: dict[str, str] = {}
    categories: list[str] = []
    i = 0
    while i < len(lines) and lines[i].strip() != SECTION_SEP:
        line = lines[i]
        if ":" in line:
            key, value = line.split(":", 1)
            key, value = key.strip().upper(), value.strip()
            if key == "CATEGORY":
                if value:
                    categories.append(value)
            else:
                header.setdefault(key, value)
        i += 1

    sections: dict[str, list[str]] = {}
    current: str | None = None
    for line in lines[i + 1 :]:
        if current is None:
            name = line.strip().rstrip(":").upper()
            if line.strip().endswith(":") and name in SECTION_NAMES:
                current = name
                sections.setdefault(current, [])
            continue
        if line.strip() == SECTION_SEP:
            current = None
            continue
        sections[current].append(line)

    if "TITLE" not in header:
        raise ParseError(f"entry #{index}: missing TITLE")
    return MTEntry(
        title=header["TITLE"],
        basename=header.get("BASENAME") or None,
        status=(header.get("STATUS") or "Publish").lower(),
        date=_parse_date(header["DATE"]) if header.get("DATE") else None,
        categories=categories,
        body="\n".join(sections.get("BODY", [])).strip("\n"),
        extended_body="\n".join(sections.get("EXTENDED BODY", [])).strip("\n"),
        image=header.get("IMAGE") or None,
    )


def parse(text: str) -> list[MTEntry]:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    entries = []
    for index, block in enumerate(text.split("\n" + ENTRY_SEP + "\n")):
        block = block.strip("\n")
        if block.endswith(ENTRY_SEP):
            block = block[: -len(ENTRY_SEP)].rstrip("\n")
        if not block.strip():
            continue
        entries.append(_parse_entry(block, index))
    return entries


def entry_url(blog_url: str | None, basename: str | None) -> str | None:
    if not blog_url or not basename:
        return None
    return f"{blog_url.rstrip('/')}/entry/{basename}"
