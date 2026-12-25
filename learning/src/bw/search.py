"""Lexical search over the author's train articles (Phase 1, minimal).

Character-bigram BM25 needs no tokenizer or model, which suits Japanese well enough for
"find articles on a related theme". With embeddings (ADR 0024), a query's vector is
compared too, and the two are mixed (`hybrid`): each score is divided by its best among the
candidates and the two are averaged. Embeddings find articles on the theme that share few
characters with it ("UFO キャッチャー" and a day at a film studio); BM25 keeps proper nouns.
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
SEMANTIC_WEIGHT = 0.5  # share of the embedding score in `hybrid`; fixed before measuring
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


def centred(v: list[float], mean: list[float]) -> list[float]:
    c = [x - m for x, m in zip(v, mean, strict=True)]
    n = math.sqrt(sum(x * x for x in c))
    return [x / n for x in c] if n else c


class Index:
    def __init__(
        self, articles: list[sqlite3.Row], vectors: dict[str, list[float]] | None = None
    ) -> None:
        """vectors: an embedding for every article, or None for BM25 only."""
        self.articles = articles
        self.vectors = None
        if vectors is not None:
            missing = [a["id"] for a in articles if a["id"] not in vectors]
            if missing:
                raise ValueError(f"{len(missing)} articles have no embedding (run `bw embed`)")
            raw = [vectors[a["id"]] for a in articles]
            dims = len(raw[0]) if raw else 0
            # the mean is summed in article order, as the writing service does
            self.mean = [sum(v[i] for v in raw) / len(raw) for i in range(dims)]
            self.vectors = [centred(v, self.mean) for v in raw]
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

    @property
    def mode(self) -> str:
        return "hybrid" if self.vectors is not None else "bm25"

    def search(
        self,
        query: str,
        k: int = 5,
        exclude: set[str] | None = None,
        qvec: list[float] | None = None,
    ) -> list[Hit]:
        """BM25, or `hybrid` when the index has embeddings and the query's vector is given."""
        q = Counter(grams(query))
        rows = []
        for i, (art, tf, n) in enumerate(zip(self.articles, self.tfs, self.lens, strict=True)):
            if exclude and art["id"] in exclude:
                continue
            score = 0.0
            for g in q:
                f = tf.get(g)
                if f:
                    score += self.idf[g] * f * (K1 + 1) / (f + K1 * (1 - B + B * n / self.avg))
            rows.append((i, score))
        if self.vectors is not None and qvec is not None:
            qc = centred(qvec, self.mean)
            sims = [sum(a * b for a, b in zip(qc, self.vectors[i], strict=True)) for i, _ in rows]
            top_sim = max(sims, default=0.0)
            top_bm = max((s for _, s in rows), default=0.0)
            if top_sim > 0:
                rows = [
                    (
                        i,
                        SEMANTIC_WEIGHT * sim / top_sim
                        + (1 - SEMANTIC_WEIGHT) * (s / top_bm if top_bm > 0 else 0.0),
                    )
                    for (i, s), sim in zip(rows, sims, strict=True)
                ]
        hits = [Hit(self.articles[i], s) for i, s in rows if s > 0]
        hits.sort(key=lambda h: (-h.score, h.article["id"]))
        return hits[:k]


def build_index(
    conn: sqlite3.Connection, min_chars: int = 0, vectors: dict[str, list[float]] | None = None
) -> Index:
    arts = [a for a in learning_articles(conn) if len(a["normalized_body"]) >= min_chars]
    return Index(arts, vectors)
