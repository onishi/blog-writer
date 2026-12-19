"""Normalize article bodies into segments.

A segment is a dict: {"kind", "text", "heading_path", "level"?}. Kinds:

- heading, paragraph, list, footnote — the author's own text; used for style analysis
- quote, code, embed, table, link    — kept but excluded from style analysis
                                      (link = a paragraph that is only a URL)
- footer                              — boilerplate detected across a source; excluded

Nothing is deleted: excluded kinds stay in `segments` so that later phases can still show
or re-classify them. Only the author's own kinds go into `normalized_body`.

The normalizer does not apply Unicode normalization (NFKC etc.): full-width/half-width
choices are part of the author's style.
"""

from __future__ import annotations

import re
from collections import Counter
from html.parser import HTMLParser

NORMALIZER_VERSION = "norm-3"

OWN_KINDS = frozenset({"heading", "paragraph", "list", "footnote"})

_URL_ONLY = re.compile(r"https?://\S+")


def _url_kind(kind: str, text: str) -> str:
    return "link" if kind == "paragraph" and _URL_ONLY.fullmatch(text) else kind


_HEADINGS = {"h1": 1, "h2": 2, "h3": 3, "h4": 4, "h5": 5, "h6": 6}
_BLOCK_TAGS = {"p", "div", "section", "article", "ul", "ol", "li", "dl", "dt", "dd", "hr"}
_VOID_TAGS = {"br", "img", "hr", "input", "meta", "link", "source", "wbr"}
_EMBED_CLASSES = (
    "hatena-asin-detail",
    "embed-card",
    "hatena-embed",
    "twitter-tweet",
    "instagram-media",
    "freezed",
    "hatena-bookmark-button",
    "hatena-star",
)


def _clean(text: str) -> str:
    lines = [re.sub(r"[ \t ]+", " ", line).strip() for line in text.split("\n")]
    out: list[str] = []
    for line in lines:
        if line or (out and out[-1]):
            out.append(line)
    return "\n".join(out).strip()


class _HtmlSegmenter(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.segments: list[dict] = []
        self.heading_path: list[tuple[int, str]] = []
        self.buf: list[str] = []
        self.buf_kind = "paragraph"
        # While capturing a special container, everything inside goes to `cap`.
        self.cap_kind: str | None = None
        self.cap_tag: str | None = None
        self.cap_depth = 0
        self.cap: list[str] = []
        self.cap_src: str | None = None
        self.heading_level: int | None = None
        self.list_depth = 0

    # -- helpers -------------------------------------------------------------
    def _path(self) -> list[str]:
        return [t for _, t in self.heading_path]

    def _emit(self, kind: str, text: str, **extra) -> None:
        text = _clean(text)
        if not text:
            return
        seg = {"kind": _url_kind(kind, text), "text": text, "heading_path": self._path()}
        seg.update(extra)
        self.segments.append(seg)

    def _flush(self) -> None:
        text = "".join(self.buf)
        # A blank line (from <br><br>) separates paragraphs in break-converted bodies.
        for part in re.split(r"\n\s*\n", text):
            self._emit(self.buf_kind, part)
        self.buf = []
        self.buf_kind = "paragraph"

    def _start_capture(self, kind: str, tag: str, src: str | None = None) -> None:
        self._flush()
        self.cap_kind, self.cap_tag, self.cap_depth, self.cap = kind, tag, 1, []
        self.cap_src = src

    # -- HTMLParser ----------------------------------------------------------
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        cls = attrs.get("class") or ""
        if self.cap_kind is not None:
            if tag == self.cap_tag:
                self.cap_depth += 1
            if tag == "br" or tag in _BLOCK_TAGS:
                self.cap.append("\n")
            return
        if tag == "blockquote":
            self._start_capture("quote", tag)
        elif tag == "pre":
            self._start_capture("code", tag)
        elif tag == "table":
            self._start_capture("table", tag)
        elif tag in ("iframe", "script", "style", "video", "audio", "object"):
            self._start_capture("embed", tag, attrs.get("src") or attrs.get("data"))
        elif tag in ("div", "figure", "span", "a", "cite") and any(
            c in cls for c in _EMBED_CLASSES
        ):
            self._start_capture("embed", tag)
        elif tag == "figure":
            self._start_capture("embed", tag)
        elif tag == "div" and "footnote" in cls:
            self._start_capture("footnote", tag)
        elif tag in _HEADINGS:
            self._flush()
            self.heading_level = _HEADINGS[tag]
        elif tag == "br":
            self.buf.append("\n")
        elif tag in ("ul", "ol"):
            self._flush()
            self.list_depth += 1
        elif tag == "li":
            self._flush()
            self.buf_kind = "list"
        elif tag in _BLOCK_TAGS:
            self._flush()

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in _VOID_TAGS:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self.cap_kind is not None:
            if tag == self.cap_tag:
                self.cap_depth -= 1
                if self.cap_depth == 0:
                    kind, text = self.cap_kind, "".join(self.cap)
                    self.cap_kind = self.cap_tag = None
                    if kind == "code":
                        text = text.strip("\n")
                        if text.strip():
                            self.segments.append(
                                {"kind": "code", "text": text, "heading_path": self._path()}
                            )
                    elif kind == "embed" and not _clean(text):
                        # keep text-less embeds (iframes, players) as markers
                        self.segments.append(
                            {
                                "kind": "embed",
                                "text": "",
                                "src": self.cap_src,
                                "heading_path": self._path(),
                            }
                        )
                    else:
                        self._emit(kind, text)
            elif tag in _BLOCK_TAGS:
                self.cap.append("\n")
            return
        if tag in _HEADINGS and self.heading_level is not None:
            level = self.heading_level
            title = _clean("".join(self.buf)).replace("\n", " ")
            self.buf = []
            self.heading_level = None
            if title:
                while self.heading_path and self.heading_path[-1][0] >= level:
                    self.heading_path.pop()
                self.segments.append(
                    {"kind": "heading", "text": title, "level": level, "heading_path": self._path()}
                )
                self.heading_path.append((level, title))
        elif tag in ("ul", "ol"):
            self._flush()
            self.list_depth = max(0, self.list_depth - 1)
        elif tag in _BLOCK_TAGS:
            self._flush()

    def handle_data(self, data):
        if self.cap_kind is not None:
            self.cap.append(data)
        else:
            self.buf.append(data)

    def close(self):
        super().close()
        if self.cap_kind is not None:  # unclosed container: keep what we captured
            self._emit(self.cap_kind, "".join(self.cap))
            self.cap_kind = None
        self._flush()


def html_to_segments(html: str) -> list[dict]:
    parser = _HtmlSegmenter()
    parser.feed(html)
    parser.close()
    return parser.segments


_MD_INLINE = [
    (re.compile(r"\[\^[^\]]+\]"), ""),  # footnote references
    (re.compile(r"<!--.*?-->"), ""),
    (re.compile(r"!\[([^\]]*)\]\([^)]*\)"), r"\1"),
    (re.compile(r"\[([^\]]+)\]\([^)]*\)"), r"\1"),
    (re.compile(r"(\*\*|__)(.+?)\1"), r"\2"),
    (re.compile(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])"), r"\1"),
    (re.compile(r"`([^`]+)`"), r"\1"),
]


def _md_inline(text: str) -> str:
    for pattern, repl in _MD_INLINE:
        text = pattern.sub(repl, text)
    return text


_MD_IMAGE = re.compile(r"!\[[^\]]*\]\(\s*<?([^)\s>]*)>?[^)]*\)")
_MD_EMBED = re.compile(r"@\[[\w-]+\]\((\S+?)\)|\{\{<\s*[\w-]+\s+(\S+?)\s*>\}\}")  # Zenn, Hugo
_MD_HTML_EMBED = re.compile(r"<(iframe|script|video|audio|object|blockquote|figure|div)\b", re.I)
_MD_ADMONITION = re.compile(r"^:::+\s*[\w-]*.*$")  # Zenn / Qiita :::message, :::note, :::details


def markdown_to_segments(md: str) -> list[dict]:
    """Segment Markdown with the same kinds as HTML: generated drafts, and articles imported
    from a Markdown folder (Zenn, Qiita, Hugo, Jekyll). Images, embeds and raw HTML blocks are
    embeds; tables are tables; footnote definitions are footnotes. The fences of :::message
    blocks are dropped and their text kept: it is the author's own."""
    segments: list[dict] = []
    heading_path: list[tuple[int, str]] = []
    para: list[str] = []
    para_kind = "paragraph"

    def path() -> list[str]:
        return [t for _, t in heading_path]

    def flush() -> None:
        nonlocal para, para_kind
        text = _clean("\n".join(para))
        if text:
            segments.append(
                {"kind": _url_kind(para_kind, text), "text": text, "heading_path": path()}
            )
        para, para_kind = [], "paragraph"

    lines = md.replace("\r\n", "\n").split("\n")
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("<!--"):
            flush()
            while i < len(lines) and "-->" not in lines[i]:
                i += 1
        elif _MD_ADMONITION.match(stripped):
            flush()
        elif stripped.startswith("|"):
            flush()
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.fullmatch(r":?-+:?", c) for c in cells if c):
                    rows.append(" ".join(_md_inline(c) for c in cells if c))
                i += 1
            text = _clean("\n".join(rows))
            if text:
                segments.append({"kind": "table", "text": text, "heading_path": path()})
            continue
        elif (m := _MD_IMAGE.fullmatch(stripped)) or (m := _MD_EMBED.fullmatch(stripped)):
            flush()
            src = next((g for g in m.groups() if g), None)
            segments.append({"kind": "embed", "text": "", "src": src, "heading_path": path()})
        elif _MD_HTML_EMBED.match(stripped):
            flush()
            block = []
            while i < len(lines) and lines[i].strip():
                block.append(lines[i])
                i += 1
            text = _clean(re.sub(r"<[^>]+>", " ", "\n".join(block)))
            src = re.search(r"\bsrc=[\"']([^\"']+)", "\n".join(block))
            segments.append(
                {"kind": "embed", "text": text, "src": src and src.group(1), "heading_path": path()}
            )
            continue
        elif m := re.match(r"^\[\^[^\]]+\]:\s*(.*)$", stripped):
            flush()
            text = _clean(_md_inline(m.group(1)))
            if text:
                segments.append({"kind": "footnote", "text": text, "heading_path": path()})
        elif stripped.startswith("```") or stripped.startswith("~~~"):
            flush()
            fence = stripped[:3]
            body = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith(fence):
                body.append(lines[i])
                i += 1
            if any(b.strip() for b in body):
                segments.append({"kind": "code", "text": "\n".join(body), "heading_path": path()})
        elif m := re.match(r"^(#{1,6})\s+(.*?)\s*#*$", stripped):
            flush()
            level, title = len(m.group(1)), _md_inline(m.group(2))
            while heading_path and heading_path[-1][0] >= level:
                heading_path.pop()
            segments.append(
                {"kind": "heading", "text": title, "level": level, "heading_path": path()}
            )
            heading_path.append((level, title))
        elif stripped.startswith(">"):
            flush()
            quote = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quote.append(lines[i].strip()[1:].lstrip())
                i += 1
            text = _clean("\n".join(quote))
            if text:
                segments.append({"kind": "quote", "text": text, "heading_path": path()})
            continue
        elif re.match(r"^([-*+]|\d+[.)])\s+", stripped):
            flush()
            para_kind = "list"
            para.append(_md_inline(re.sub(r"^([-*+]|\d+[.)])\s+", "", stripped)))
            flush()
        elif not stripped:
            flush()
        elif re.fullmatch(r"[-*_]{3,}", stripped):
            flush()
        else:
            para.append(_md_inline(stripped))
        i += 1
    flush()
    return segments


def own_text(segments: list[dict]) -> str:
    return "\n\n".join(s["text"] for s in segments if s["kind"] in OWN_KINDS)


# -- footer detection --------------------------------------------------------

FOOTER_TAIL = 3  # look at the last N own-text segments of each article


def _footer_key(text: str) -> str:
    return re.sub(r"\s+", "", text)


def detect_footers(
    all_segments: list[list[dict]], min_count: int = 3, min_ratio: float = 0.3
) -> set[str]:
    """Return footer keys: tail segments repeated across many articles of one source."""
    counts: Counter[str] = Counter()
    for segments in all_segments:
        tail = [s for s in segments if s["kind"] in OWN_KINDS][-FOOTER_TAIL:]
        counts.update({_footer_key(s["text"]) for s in tail})
    threshold = max(min_count, int(len(all_segments) * min_ratio + 0.999))
    return {key for key, c in counts.items() if c >= threshold}


def apply_footers(segments: list[dict], footer_keys: set[str], patterns: list[str]) -> list[dict]:
    """Mark footer segments in the article tail. Returns a new list."""
    compiled = [re.compile(p) for p in patterns]
    restored = []
    for seg in segments:  # undo a previous marking so that re-running is idempotent
        seg = dict(seg)
        if seg["kind"] == "footer":
            seg["kind"] = seg.pop("original_kind", "paragraph")
        restored.append(seg)
    own_idx = [i for i, s in enumerate(restored) if s["kind"] in OWN_KINDS]
    tail = set(own_idx[-FOOTER_TAIL:])
    out = []
    for i, seg in enumerate(restored):
        if i in tail and (
            _footer_key(seg["text"]) in footer_keys or any(p.search(seg["text"]) for p in compiled)
        ):
            seg["original_kind"] = seg["kind"]
            seg["kind"] = "footer"
        out.append(seg)
    return out
