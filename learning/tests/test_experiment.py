import pytest

from bw import cluster, corpus, evaluation, experiment, generate, judge, llm, profile, style


@pytest.fixture
def ready(loaded):
    provider = llm.FakeProvider()
    style.extract(loaded, provider, min_chars=100)
    cluster.run(loaded, provider, k=2, min_chars=100)
    profile.build(loaded, provider, min_chars=100)
    evaluation.make_eval_tasks(loaded, provider)
    evaluation.make_eval_tasks(loaded, provider, source="train-loo", min_chars=100)
    return loaded


def _candidate(conn) -> dict:
    active = profile.load(conn)
    rule = next(r for r in active["rules"] if r["source"] == "llm" and r["layer"] == "global")
    return profile.derive(conn, drop=[rule["id"]], add=[{"text": "結論を最初に書く"}], note="test")


def test_later_builds_start_as_drafts(ready):
    first = profile.load(ready)
    second = profile.build(ready, None, min_chars=100)
    assert second["status"] == "draft" and second["version"] == 2
    assert profile.load(ready)["id"] == first["id"]  # the active one is still used
    actions = [e["action"] for e in profile.history(ready)["events"]]
    assert actions == ["build", "build"]


def test_derive_copies_rules_with_changes(ready):
    active = profile.load(ready)
    cand = _candidate(ready)
    assert cand["status"] == "draft" and cand["id"] != active["id"]
    assert len(cand["rules"]) == len(active["rules"])  # one dropped, one added
    assert any(r["text"] == "結論を最初に書く" and r["source"] == "manual" for r in cand["rules"])
    assert "結論を最初に書く" in profile.render(cand)
    assert "結論を最初に書く" not in profile.render(active)
    with pytest.raises(ValueError, match="no active rules"):
        profile.derive(ready, drop=["rule_missing"])
    with pytest.raises(ValueError, match="nothing to change"):
        profile.derive(ready)


def test_compare_stages_promote_and_rollback(ready):
    provider = llm.FakeProvider()
    active = profile.load(ready)
    cand = _candidate(ready)
    with pytest.raises(ValueError, match="only a staged profile"):
        experiment.promote(ready, cand["id"])

    c = experiment.compare(ready, provider, cand["id"])
    assert not c.failed and c.metrics["incomplete"] == 0
    pooled = c.metrics["pooled"]
    assert pooled["tasks"] > 0 and pooled["rounds"] == 2 * pooled["tasks"]
    assert set(c.metrics["datasets"]) == set(experiment.default_datasets(ready))
    assert c.verdict == "same" and c.staged  # the fake judge always picks label A: 50%
    assert profile.load(ready, cand["id"])["status"] == "staged"

    # the draft's generations never stand in for the live condition
    task = evaluation._tasks(ready, evaluation.latest_dataset(ready), False)[0]
    live = evaluation.latest_generations(ready, task["id"])["profile_rag"]
    assert live["profile_version"] == active["id"]

    # cached: a second comparison makes no calls
    again = experiment.compare(ready, provider, cand["id"])
    assert again.calls == 0 and again.metrics["pooled"] == pooled

    # pair judgments stay out of the condition report
    assert judge.report(ready, store=False)["judgments"] == 0

    out = experiment.promote(ready, cand["id"])
    assert out == {"active": cand["id"], "retired": active["id"], "comparison": again.id}
    assert profile.load(ready)["id"] == cand["id"]
    assert profile.load(ready, active["id"])["status"] == "retired"
    live = evaluation.latest_generations(ready, task["id"])["profile_rag"]
    assert live["profile_version"] == cand["id"]

    back = experiment.rollback(ready, note="worse in use")
    assert back == {"active": active["id"], "retired": cand["id"]}
    assert profile.load(ready)["id"] == active["id"]
    with pytest.raises(RuntimeError, match="nothing to roll back"):
        experiment.rollback(ready)  # the first profile replaced none
    actions = [e["action"] for e in profile.history(ready)["events"]]
    assert actions == ["build", "derive", "stage", "retire", "promote", "rollback", "rollback"]


def test_worse_candidate_is_not_staged_or_promoted(ready, monkeypatch):
    monkeypatch.setattr(experiment, "WIN_WORSE", 0.9)  # 50% now counts as worse
    cand = _candidate(ready)
    c = experiment.compare(ready, llm.FakeProvider(), cand["id"])
    assert c.verdict == "worse" and not c.staged
    assert any("judge preferred" in r for r in c.reasons)
    assert profile.load(ready, cand["id"])["status"] == "draft"
    # even if forced to staged, promote checks the latest comparison
    ready.execute("UPDATE style_profiles SET status = 'staged' WHERE id = ?", (cand["id"],))
    with pytest.raises(ValueError, match="worse"):
        experiment.promote(ready, cand["id"])


def test_promote_needs_a_current_comparison(ready, monkeypatch):
    cand = _candidate(ready)
    experiment.compare(ready, llm.FakeProvider(), cand["id"])
    monkeypatch.setattr(generate, "GENERATE_PROMPT_VERSION", "generate-99")
    with pytest.raises(ValueError, match="compare again"):
        experiment.promote(ready, cand["id"])


def test_incomplete_comparison_does_not_stage(ready):
    cand = _candidate(ready)
    c = experiment.compare(ready, llm.FakeProvider(), cand["id"], max_calls=1)
    assert c.verdict == "incomplete" and not c.staged


def test_comparisons_never_use_the_test_split(ready):
    provider = llm.FakeProvider()
    cand = _candidate(ready)
    ready.execute(
        "INSERT INTO eval_datasets (id, split, split_version, prompt_version, model, created_at)"
        " VALUES ('evalset_test', 'test', 'v', 'p', 'm', 'now')"
    )
    with pytest.raises(ValueError, match="release checks"):
        experiment.compare(ready, provider, cand["id"], datasets=["evalset_test"])
    with pytest.raises(corpus.HeldOutAccessError):
        corpus.held_out_articles(ready, "test", purpose="tuning")


def test_verdict_thresholds():
    def m(win, dc=0.3, db=0.3, fc=0.5, fb=0.5):
        return {
            "win": win,
            "distance": {"candidate": dc, "baseline": db},
            "fabricated": {"candidate": fc, "baseline": fb},
        }

    assert experiment.verdict(m(0.7))[0] == "better"
    assert experiment.verdict(m(0.5))[0] == "same"
    assert experiment.verdict(m(0.3))[0] == "worse"
    assert experiment.verdict(m(0.7, dc=0.35))[0] == "worse"
    assert experiment.verdict(m(0.7, fc=0.9))[0] == "worse"
    assert experiment.verdict(m(None))[0] == "incomplete"
