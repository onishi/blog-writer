"""Embeddings for semantic search over the train articles (Phase 1 / 5-C, ADR 0024).

An article is embedded as its title and the first `DOC_CHARS` characters of its normalized
body. Longer inputs were worse: the embedding of a whole article leans toward "a post by this
author" and the same few articles came out on top for every theme. For the same reason the
vectors are centred on the mean of the indexed articles before the cosine (search.py).

Vectors are rounded to `DIGITS` decimals when stored, and only the stored values are used, so
the writing service (packages/writing-engine), reading them from the artifact, scores exactly
as this side does. A query's vector is kept too (`query_embeddings`), so a rerun finds the same
references without asking the model again.

Embedding calls are not text generation: they do not go through `llm.call` and are not in
`llm_calls`. `bw embed` reports how many it made.
"""

from __future__ import annotations

import hashlib
import json
import math
import sqlite3
from typing import Protocol

from .corpus import learning_articles
from .ids import now, sha256

MODEL = "gemini-embedding-2"
DIMENSIONS = 768
DOC_CHARS = 1000
DIGITS = 6
PREPROCESSING = f"embed-1: title + newline + normalized_body[:{DOC_CHARS}]; centred, cosine"
BATCH = 50


class EmbeddingError(RuntimeError):
    pass


class Embedder(Protocol):
    model: str
    dimensions: int

    def embed(self, texts: list[str], kind: str) -> list[list[float]]:
        """kind: 'document' or 'query'."""
        ...


def spec_of(embedder: Embedder) -> dict:
    return {
        "kind": "dense",
        "model": embedder.model,
        "dimensions": embedder.dimensions,
        "preprocessing": PREPROCESSING,
    }


def spec_key(spec: dict) -> str:
    return f"{spec['model']}/{spec['dimensions']}/{spec['preprocessing']}"


class GeminiEmbedder:
    """gemini-embedding-2 via google-genai. Reads GEMINI_API_KEY."""

    def __init__(self, model: str = MODEL, dimensions: int = DIMENSIONS) -> None:
        try:
            from google import genai
            from google.genai import errors, types
        except ImportError as exc:  # pragma: no cover - depends on install
            raise EmbeddingError(
                "google-genai is not installed: pip install -e '.[gemini]'"
            ) from exc
        self._errors, self._types = errors, types
        try:
            self.client = genai.Client()
        except ValueError as exc:
            raise EmbeddingError(f"Gemini client: {exc} (set GEMINI_API_KEY)") from exc
        self.model, self.dimensions = model, dimensions

    def embed(self, texts: list[str], kind: str) -> list[list[float]]:
        types = self._types
        task = "RETRIEVAL_DOCUMENT" if kind == "document" else "RETRIEVAL_QUERY"
        out: list[list[float]] = []
        for i in range(0, len(texts), BATCH):
            batch = texts[i : i + BATCH]
            # one Content per text: a plain list of strings is embedded as one input
            contents = [types.Content(parts=[types.Part(text=t)]) for t in batch]
            try:
                r = self.client.models.embed_content(
                    model=self.model,
                    contents=contents,
                    config=types.EmbedContentConfig(
                        task_type=task, output_dimensionality=self.dimensions
                    ),
                )
            except self._errors.APIError as exc:
                raise EmbeddingError(f"Gemini API error {exc.code}: {exc.message}") from exc
            if len(r.embeddings or []) != len(batch):
                raise EmbeddingError(
                    f"asked for {len(batch)} embeddings, got {len(r.embeddings or [])}"
                )
            out += [list(e.values) for e in r.embeddings]
        return out


class FakeEmbedder:
    """Offline and deterministic: hashed character bigrams, so similar texts are close."""

    model = "fake-embedding"
    dimensions = 64

    def embed(self, texts: list[str], kind: str) -> list[list[float]]:
        out = []
        for t in texts:
            v = [0.0] * self.dimensions
            for i in range(len(t) - 1):
                h = hashlib.sha256(t[i : i + 2].encode()).digest()
                v[h[0] % self.dimensions] += 1.0 if h[1] % 2 else -1.0
            out.append(v)
        return out


def make_embedder(name: str | None) -> Embedder:
    if name in (None, "fake"):
        return FakeEmbedder()
    if name == "gemini":
        return GeminiEmbedder()
    raise ValueError(f"no embeddings for provider {name!r} (fake | gemini)")


def rounded(v: list[float]) -> list[float]:
    """Unit length, then rounded: what is stored and compared, on both sides."""
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [round(x / n, DIGITS) for x in v]


def document_text(article: sqlite3.Row | dict) -> str:
    return f"{article['title']}\n{article['normalized_body'][:DOC_CHARS]}"


def embed_articles(conn: sqlite3.Connection, embedder: Embedder) -> dict:
    """Embed the train articles that have no vector under this spec, or a stale one."""
    key = spec_key(spec_of(embedder))
    have = {
        r["article_id"]: r["input_hash"]
        for r in conn.execute(
            "SELECT article_id, input_hash FROM article_embeddings WHERE spec = ?", (key,)
        )
    }
    todo = []
    for a in learning_articles(conn):
        text = document_text(a)
        if have.get(a["id"]) != sha256(text):
            todo.append((a["id"], text))
    vectors = embedder.embed([t for _, t in todo], "document") if todo else []
    with conn:
        for (art_id, text), v in zip(todo, vectors, strict=True):
            conn.execute(
                "INSERT OR REPLACE INTO article_embeddings"
                " (article_id, spec, input_hash, vector, created_at) VALUES (?, ?, ?, ?, ?)",
                (art_id, key, sha256(text), json.dumps(rounded(v)), now()),
            )
    total = conn.execute(
        "SELECT COUNT(*) FROM article_embeddings WHERE spec = ?", (key,)
    ).fetchone()[0]
    return {"spec": spec_of(embedder), "embedded": len(todo), "stored": total}


def article_vectors(conn: sqlite3.Connection, spec: dict) -> dict[str, list[float]]:
    """Stored vectors of the current train articles whose text has not changed since."""
    key = spec_key(spec)
    rows = {
        r["article_id"]: r
        for r in conn.execute(
            "SELECT article_id, input_hash, vector FROM article_embeddings WHERE spec = ?", (key,)
        )
    }
    out = {}
    for a in learning_articles(conn):
        r = rows.get(a["id"])
        if r is not None and r["input_hash"] == sha256(document_text(a)):
            out[a["id"]] = json.loads(r["vector"])
    return out


def query_vector(conn: sqlite3.Connection, embedder: Embedder, query: str) -> list[float]:
    key = spec_key(spec_of(embedder))
    qh = sha256(query)
    row = conn.execute(
        "SELECT vector FROM query_embeddings WHERE spec = ? AND query_hash = ?", (key, qh)
    ).fetchone()
    if row:
        return json.loads(row[0])
    v = rounded(embedder.embed([query], "query")[0])
    with conn:
        conn.execute(
            "INSERT OR REPLACE INTO query_embeddings (spec, query_hash, vector, created_at)"
            " VALUES (?, ?, ?, ?)",
            (key, qh, json.dumps(v), now()),
        )
    return v
