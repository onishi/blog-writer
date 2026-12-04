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
