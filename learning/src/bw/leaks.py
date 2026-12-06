"""Facts borrowed from reference articles (Phase 2-C).

References may lend style only. A term (katakana word, Latin word, or a name with an honorific)
that a reference and the output share, but the brief does not contain, is a suspect: maybe an
event, product or person carried over from the reference.
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections import Counter

_TERM = re.compile(r"[ァ-ヴー]{3,}|[A-Za-z][A-Za-z0-9.+#-]{2,}|[一-鿿]{2,}(?:さん|氏|くん|ちゃん)")


# facts to hide in reference excerpts: URLs, Hatena ids, names with honorifics, place names,
# katakana and Latin words, numbers. Terms the brief contains or the author uses often stay.
_FACT = re.compile(
    "|".join(
        [
            r"https?://[^\s)>\]]+",
            r"id:[A-Za-z0-9_-]+",
            r"[一-鿿ァ-ヴA-Za-z]{1,8}(?:さん|氏|くん|ちゃん|先生)",
            r"(?:北海道|東京都|[一-鿿]{2,3}[府県])?(?:[一-鿿]{1,3}[市郡区町村])+(?![一-鿿])",
            r"北海道|東京都|[一-鿿]{2,3}[府県]",
            r"[ァ-ヴー]{3,}",
            r"[A-Za-z][A-Za-z0-9.+#-]{2,}",
            r"[0-9０-９][0-9０-９,.]*",
        ]
    )
)
MASK = "〇〇"


def mask_facts(text: str, brief: dict, common: set[str]) -> str:
    """Replace likely facts with 〇〇, so a reference lends its style but not its events."""
    brief_text = json.dumps(brief, ensure_ascii=False).lower()

    def sub(m: re.Match) -> str:
        t = m.group(0)
        return t if t.lower() in common or t.lower() in brief_text else MASK

    return re.sub(f"(?:{MASK})+", MASK, _FACT.sub(sub, text))


def terms(text: str) -> set[str]:
    return {t.lower() for t in _TERM.findall(text)}


def common_terms(articles: list[sqlite3.Row], min_articles: int = 3) -> set[str]:
    """Terms the author uses in several articles: habits and everyday words, not facts."""
    df: Counter = Counter()
    for a in articles:
        df.update(terms(a["normalized_body"]))
    return {t for t, n in df.items() if n >= min_articles}


def leak_check(
    output: str, brief: dict, ref_bodies: list[str], common: set[str], control: str = ""
) -> list[str]:
    """Terms from references that appear in the output but not in the brief.

    `control` is another output for the same brief written without references (plain_llm):
    terms it uses too are what any writer would say, so they do not count.
    """
    allowed = terms(json.dumps(brief, ensure_ascii=False)) | terms(control) | common
    ref_terms = set().union(*(terms(b) for b in ref_bodies)) if ref_bodies else set()
    return sorted((terms(output) & ref_terms) - allowed)
