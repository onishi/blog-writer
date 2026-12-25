import json

import pytest
from conftest import BLOG, FIXTURE

from bw import cluster, embedding, evaluation, generate, llm, profile, search, style
from bw.cli import main


@pytest.fixture
def with_profile(loaded):
    style.extract(loaded, llm.FakeProvider(), min_chars=100)
    cluster.run(loaded, llm.FakeProvider(), k=2, min_chars=100)
    profile.build(loaded, llm.FakeProvider(), min_chars=100)
    return loaded


def test_embed_only_train_articles_and_only_once(loaded):
    emb = embedding.FakeEmbedder()
    first = embedding.embed_articles(loaded, emb)
    assert first["embedded"] == first["stored"] > 0
    assert embedding.embed_articles(loaded, emb)["embedded"] == 0
    ids = [r[0] for r in loaded.execute("SELECT article_id FROM article_embeddings")]
    splits = {
        r[0]
        for r in loaded.execute(
            f"SELECT split FROM source_articles WHERE id IN ({','.join('?' * len(ids))})", ids
        )
    }
    assert splits == {"train"}  # held-out articles are never embedded
    # stored rounded and of unit length, which is what both sides compare
    v = json.loads(loaded.execute("SELECT vector FROM article_embeddings").fetchone()[0])
    assert len(v) == emb.dimensions
    assert abs(sum(x * x for x in v) - 1) < 1e-4
    assert all(round(x, embedding.DIGITS) == x for x in v)


def test_changed_article_is_embedded_again_and_stale_vectors_are_not_used(loaded):
    emb = embedding.FakeEmbedder()
    embedding.embed_articles(loaded, emb)
    spec = embedding.spec_of(emb)
    art = next(iter(embedding.article_vectors(loaded, spec)))
    with loaded:
        loaded.execute(
            "UPDATE source_articles SET normalized_body = normalized_body || '追記' WHERE id = ?",
            (art,),
        )
    assert art not in embedding.article_vectors(loaded, spec)
    assert embedding.embed_articles(loaded, emb)["embedded"] == 1
    assert art in embedding.article_vectors(loaded, spec)


def test_hybrid_index_needs_every_article_embedded(loaded):
    emb = embedding.FakeEmbedder()
    embedding.embed_articles(loaded, emb)
    vectors = embedding.article_vectors(loaded, embedding.spec_of(emb))
    vectors.pop(next(iter(vectors)))
    with pytest.raises(ValueError, match="bw embed"):
        search.build_index(loaded, vectors=vectors)


def test_hybrid_mixes_both_scores_and_bm25_stays_without_a_query_vector(loaded):
    emb = embedding.FakeEmbedder()
    embedding.embed_articles(loaded, emb)
    vectors = embedding.article_vectors(loaded, embedding.spec_of(emb))
    index = search.build_index(loaded, vectors=vectors)
    plain = search.build_index(loaded)
    assert index.mode == "hybrid" and plain.mode == "bm25"
    query = plain.articles[0]["title"]
    # no query vector: exactly BM25
    assert [(h.article["id"], h.score) for h in index.search(query)] == [
        (h.article["id"], h.score) for h in plain.search(query)
    ]
    qvec = embedding.query_vector(loaded, emb, query)
    hits = index.search(query, k=len(index.articles), qvec=qvec)
    assert hits and all(0 < h.score <= 1 for h in hits)
    # a query with no shared characters still finds articles by meaning
    assert not plain.search("ｘｙｚ")
    assert index.search("ｘｙｚ", qvec=embedding.query_vector(loaded, emb, "ｘｙｚ")) is not None
    # exclusion still holds
    top = hits[0].article["id"]
    assert top not in {h.article["id"] for h in index.search(query, exclude={top}, qvec=qvec)}


def test_query_vectors_are_kept(loaded):
    class Counting(embedding.FakeEmbedder):
        calls = 0

        def embed(self, texts, kind):
            Counting.calls += 1
            return super().embed(texts, kind)

    emb = Counting()
    a = embedding.query_vector(loaded, emb, "週末の家族")
    b = embedding.query_vector(loaded, emb, "週末の家族")
    assert a == b and Counting.calls == 1


def test_generate_hybrid_is_stored_beside_bm25(with_profile):
    provider = llm.FakeProvider()
    emb = embedding.FakeEmbedder()
    evaluation.make_eval_tasks(with_profile, provider)
    with pytest.raises(ValueError, match="bw embed"):
        generate.run(with_profile, provider, condition="profile_rag", embedder=emb)
    embedding.embed_articles(with_profile, emb)
    assert generate.run(with_profile, provider, condition="profile_rag").done > 0
    r = generate.run(with_profile, provider, condition="profile_rag", embedder=emb)
    assert r.done > 0 and not r.failed
    assert generate.run(with_profile, provider, condition="profile_rag", embedder=emb).done == 0
    rows = with_profile.execute(
        "SELECT condition, checks FROM generation_runs WHERE condition LIKE 'profile_rag%'"
    ).fetchall()
    modes = {(r["condition"], json.loads(r["checks"])["search"]) for r in rows}
    assert modes == {("profile_rag", "bm25"), ("profile_rag_hybrid", "hybrid")}
    report = evaluation.evaluate(with_profile)
    assert "profile_rag_hybrid" in report["summary"]


def test_prompt_cases_carry_the_query_vector(with_profile):
    provider = llm.FakeProvider()
    emb = embedding.FakeEmbedder()
    evaluation.make_eval_tasks(with_profile, provider)
    embedding.embed_articles(with_profile, emb)
    ds = evaluation.latest_dataset(with_profile)
    cases = generate.prompt_cases(with_profile, [ds], emb)
    assert cases and all(len(c["query_vector"]) == emb.dimensions for c in cases)
    assert "query_vector" not in generate.prompt_cases(with_profile, [ds])[0]


def test_cli_embed_and_search(tmp_path, capsys):
    db = str(tmp_path / "bw.sqlite")
    assert main(["--db", db, "import", str(FIXTURE), "--blog-url", BLOG]) == 0
    assert main(["--db", db, "split", "--ratios", "0.6,0.2,0.2"]) == 0
    assert main(["--db", db, "embed", "--embedder", "fake"]) == 0
    capsys.readouterr()
    assert main(["--db", db, "search", "週末", "--search", "hybrid", "--embedder", "fake"]) == 0
    assert capsys.readouterr().out.strip()
