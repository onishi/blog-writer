import pytest

from bw import (
    blind,
    cluster,
    corpus,
    evaluation,
    experiment,
    generate,
    judge,
    llm,
    profile,
    release,
    style,
)


@pytest.fixture
def ready(loaded):
    provider = llm.FakeProvider()
    style.extract(loaded, provider, min_chars=100)
    cluster.run(loaded, provider, k=2, min_chars=100)
    profile.build(loaded, provider, min_chars=100)
    evaluation.make_eval_tasks(loaded, provider)
    return loaded


def _test_reads(conn) -> int:
    return conn.execute(
        "SELECT COUNT(*) FROM learning_jobs WHERE type = 'test_split_access'"
    ).fetchone()[0]


def test_release_check_reads_the_test_split_and_logs_it(ready):
    validation = evaluation.latest_dataset(ready)
    out = release.check(ready, llm.FakeProvider())
    assert out["tasks"] > 0 and not out["failed"]
    assert isinstance(out["passed"], bool) and out["reasons"]
    assert set(out["judge"]) == set(release.CONDITIONS)
    split = ready.execute(
        "SELECT split FROM eval_datasets WHERE id = ?", (out["dataset_id"],)
    ).fetchone()[0]
    assert split == "test"
    assert _test_reads(ready) == 1 and out["uses"] == 1
    # the test set never becomes the default dataset
    assert evaluation.latest_dataset(ready) == validation
    again = release.check(ready, llm.FakeProvider())
    assert again["calls"] == 0 and again["uses"] == 2 and _test_reads(ready) == 2


def test_optimization_commands_cannot_read_the_test_set(ready):
    provider = llm.FakeProvider()
    ds = release.check(ready, provider)["dataset_id"]
    with pytest.raises(corpus.HeldOutAccessError):
        evaluation.make_eval_tasks(ready, provider, source="test")
    for call in (
        lambda: generate.run(ready, provider, "profile_rag", ds),
        lambda: evaluation.run_baseline(ready, provider, ds),
        lambda: evaluation.evaluate(ready, ds),
        lambda: judge.run(ready, provider, ds),
        lambda: blind.export(ready, dataset_id=ds),
    ):
        with pytest.raises(corpus.HeldOutAccessError):
            call()
    cand = profile.build(ready, None, min_chars=100)
    with pytest.raises(ValueError, match="release checks"):
        experiment.compare(ready, provider, cand["id"], datasets=[ds])


def test_decide_needs_profile_ahead_of_both_baselines():
    stats = {
        "summary": {
            "plain_llm": {"overall": 0.5},
            "rag_only": {"overall": 0.35},
            "profile_rag": {"overall": 0.3},
        }
    }
    rep = {
        "summary": {"plain_llm": {"rank": 3}, "rag_only": {"rank": 2}, "profile_rag": {"rank": 1}},
        "pairs": {"plain_llm > profile_rag": 0.0, "profile_rag > rag_only": 0.7},
    }
    assert release.decide(stats, rep)[0] is True
    rep["pairs"]["profile_rag > rag_only"] = 0.5
    assert release.decide(stats, rep)[0] is False
    rep["pairs"]["profile_rag > rag_only"] = 0.7
    stats["summary"]["profile_rag"]["overall"] = 0.6
    assert release.decide(stats, rep)[0] is False


def test_eras_and_history(ready):
    provider = llm.FakeProvider()
    evaluation.run_baseline(ready, provider)
    generate.run(ready, provider, "profile_rag")
    stats = evaluation.evaluate(ready)
    assert stats["by_era"] and sum(e["tasks"] for e in stats["by_era"].values()) == stats["tasks"]
    judge.run(ready, provider)
    rep = judge.report(ready)
    assert sum(e["tasks"] for e in rep["by_era"].values()) == rep["tasks"]
    kinds = [i["kind"] for i in release.history(ready)]
    assert kinds == ["stats", "llm_judge"]
    assert release.history(ready)[0]["profile_id"] == profile.active_id(ready)


def test_era_of():
    eras = ["2011-2019", "2022-2026"]
    assert evaluation.era_of(eras, "2015-03-01T00:00:00") == "2011-2019"
    assert evaluation.era_of(eras, "2024-01-01") == "2022-2026"
    assert evaluation.era_of(eras, "2020-05-05") == "other"
    assert evaluation.era_of(eras, None) == "unknown"
