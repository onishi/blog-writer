"""Lexical search over the author's train articles (Phase 1, minimal).

Character-bigram BM25 needs no tokenizer or model, which suits Japanese well enough for
"find articles on a related theme". Embedding search can replace it later (ADR 0007).
Only `corpus.learning_articles()` is indexed, so held-out articles are never returned.
"""

from __future__ import annotations

import math
import re
import sqlite3
from collections import Counter
from dataclasses import dataclass

from .corpus import learning_articles

K1, B = 1.2, 0.75
_NOISE = re.compile(r"[\s、。，．・「」『』（）()\[\]【】!！?？:：/\-]+")


def grams(text: str) -> list[str]:
    text = _NOISE.sub(" ", text.lower())
    out = []
    for chunk in text.split():
        if len(chunk) == 1:
            out.append(chunk)
        out += [chunk[i : i + 2] for i in range(len(chunk) - 1)]
    return out


@dataclass
class Hit:
    article: sqlite3.Row
    score: float


class Index:
    def __init__(self, articles: list[sqlite3.Row]) -> None:
        self.articles = articles
        # the title counts twice: it says what the article is about
        self.tfs = [
            Counter(grams(f"{a['title']} {a['title']} {a['normalized_body']}")) for a in articles
        ]
        self.lens = [sum(tf.values()) for tf in self.tfs]
        self.avg = sum(self.lens) / max(1, len(self.lens))
        df: Counter = Counter()
        for tf in self.tfs:
            df.update(tf.keys())
        n = len(articles)
        self.idf = {g: math.log(1 + (n - d + 0.5) / (d + 0.5)) for g, d in df.items()}

    def search(self, query: str, k: int = 5, exclude: set[str] | None = None) -> list[Hit]:
        q = Counter(grams(query))
        hits = []
        for art, tf, n in zip(self.articles, self.tfs, self.lens, strict=True):
            if exclude and art["id"] in exclude:
                continue
            score = 0.0
            for g in q:
                f = tf.get(g)
                if f:
                    score += self.idf[g] * f * (K1 + 1) / (f + K1 * (1 - B + B * n / self.avg))
            if score > 0:
                hits.append(Hit(art, score))
        hits.sort(key=lambda h: (-h.score, h.article["id"]))
        return hits[:k]


def build_index(conn: sqlite3.Connection, min_chars: int = 0) -> Index:
    return Index([a for a in learning_articles(conn) if len(a["normalized_body"]) >= min_chars])
