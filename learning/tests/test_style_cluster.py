import json

import pytest

from bw import cluster, llm, style


@pytest.fixture
def extracted(loaded):
    style.extract(loaded, llm.FakeProvider(), min_chars=100)
    return loaded


def test_extract_uses_learning_articles_only_and_caches(extracted):
    splits = {
        r[0]
        for r in extracted.execute(
            "SELECT DISTINCT a.split FROM style_features f JOIN source_articles a"
            " ON a.id = f.article_id"
        )
    }
    assert splits == {"train"}
    again = style.extract(extracted, llm.FakeProvider(), min_chars=100)
    assert again.calls == 0 and again.llm_skipped == again.stats


def test_evidence_quotes_are_verified(extracted):
    rows = extracted.execute(
        "SELECT evidence FROM style_features WHERE extractor = 'llm_traits'"
    ).fetchall()
    evidence = [e for r in rows for e in json.loads(r[0])]
    assert any(e["verified"] for e in evidence)
    assert all(not e["verified"] for e in evidence if e["quote"] == "架空")


def test_cluster_run_is_stored_and_named(extracted):
    report = cluster.run(extracted, llm.FakeProvider(), min_chars=100)
    assert report["k"] >= 2
    assert (
        sum(c["size"] for c in report["clusters"])
        == extracted.execute(
            "SELECT COUNT(*) FROM style_features WHERE extractor = 'llm_traits'"
        ).fetchone()[0]
    )
    assert all(c["name"] and c["name"].startswith("文体") for c in report["clusters"])
    assert cluster.report(extracted)["run_id"] == report["run_id"]


def test_cluster_is_deterministic(extracted):
    a = cluster.run(extracted, None, k=3, min_chars=100)
    b = cluster.run(extracted, None, k=3, min_chars=100)
    assert [c["size"] for c in a["clusters"]] == [c["size"] for c in b["clusters"]]
    assert a["clusters"][0]["name"] is None


def test_cluster_needs_features(loaded):
    with pytest.raises(RuntimeError, match="extract"):
        cluster.run(loaded, None, min_chars=100)


def test_kmeans_separates_obvious_groups():
    pts = [[0.0, 0.0], [0.1, 0.0], [0.0, 0.1], [5.0, 5.0], [5.1, 5.0], [5.0, 5.1]]
    labels, _, _ = cluster.kmeans(pts, 2, seed=1)
    assert labels[0] == labels[1] == labels[2] != labels[3] == labels[4] == labels[5]
    assert cluster.silhouette(pts, labels) > 0.9
