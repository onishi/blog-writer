import json

import pytest

from bw import cluster, evaluation, generate, leaks, llm, profile, search, style


@pytest.fixture
def clustered(loaded):
    style.extract(loaded, llm.FakeProvider(), min_chars=100)
    cluster.run(loaded, llm.FakeProvider(), k=2, min_chars=100)
    return loaded


@pytest.fixture
def with_profile(clustered):
    profile.build(clustered, llm.FakeProvider(), min_chars=100)
    return clustered


def test_eras_recent_and_before():
    years = [2011, 2012, 2012, 2014, 2016, 2019, 2022, 2025, 2026]
    assert profile.eras(years) == [(2011, 2019), (2022, 2026)]
    assert profile.eras([2015, 2022, 2025, 2026]) == [(2015, 2026)]  # too few older ones
    assert profile.eras([2020]) == [(2020, 2020)]
    assert profile.eras([]) == []


def test_stat_rules_follow_the_numbers():
    s = {
        "n": 3,
        "polite_share": 0.9,
        "endings": {"polite": 0.6, "past": 0.4},
        "pronouns": {"boku": 0.0, "watashi": 1.0, "ore": 0.0},
        "first_person_per_1k": 3.0,
        "sent_len_median": 30,
        "sent_len_p90": 60,
        "comma_per_sent": 1.2,
        "sents_per_para": 2.0,
        "para_len_mean": 80,
        "exclaim_rate": 0.0,
        "heading_per_1k": 1.0,
        "list_ratio": 0.1,
        "n_chars": 1200,
    }
    texts = [r["text"] for r in profile.stat_rules(s)]
    assert any("です・ます調" in t for t in texts)
    assert any("「私」" in t for t in texts)
    assert any("ほとんど使わない" in t for t in texts)
    assert profile.stat_rules(s) == profile.stat_rules(s)


def test_profile_layers_and_evidence(with_profile):
    prof = profile.load(with_profile)
    assert prof["status"] == "active" and prof["version"] == 1
    assert prof["clusters"] and prof["cluster_run_id"]
    assert prof["feedback"] == []
    layers = {r["layer"] for r in prof["rules"]}
    assert {"global", "cluster"} <= layers
    scopes = {r["scope"] for r in prof["rules"] if r["layer"] == "global"}
    assert {"body", "structure", "title"} <= scopes
    llm_rules = [r for r in prof["rules"] if r["source"] == "llm"]
    verified = {e["verified"] for r in llm_rules for e in r["evidence"]}
    assert verified == {True, False}  # the fake makes one real and one invented quote
    # evidence points at train articles only
    ids = [e["article_id"] for r in llm_rules for e in r["evidence"] if e["article_id"]]
    splits = {
        with_profile.execute("SELECT split FROM source_articles WHERE id = ?", (i,)).fetchone()[0]
        for i in ids
    }
    assert splits == {"train"}


def test_new_profile_retires_the_old_one_unless_draft(with_profile):
    first = profile.load(with_profile)
    second = profile.build(with_profile, None, min_chars=100)
    assert second["version"] == 2 and second["status"] == "active"
    assert profile.load(with_profile, first["id"])["status"] == "retired"
    draft = profile.build(with_profile, None, min_chars=100, draft=True)
    assert draft["status"] == "draft"
    assert profile.load(with_profile)["id"] == second["id"]
    assert all(r["source"] == "stats" for r in draft["rules"])


def test_render_uses_current_era_and_cluster(with_profile):
    prof = profile.load(with_profile)
    c = prof["clusters"][0]
    text = profile.render(prof, c["index"])
    assert prof["current_era"] in text and c["name"] in text
    old_eras = [e for e in prof["eras"] if e != prof["current_era"]]
    for r in prof["rules"]:
        if r["layer"] == "global" and r["era"] in old_eras:
            assert r["text"] not in text or any(
                r2["text"] == r["text"] and r2["era"] == prof["current_era"] for r2 in prof["rules"]
            )


def test_search_finds_train_articles_only(loaded):
    index = search.build_index(loaded)
    art = index.articles[0]
    hits = index.search(art["title"], k=3)
    assert hits and hits[0].article["id"] == art["id"]
    held_out = {
        r[0] for r in loaded.execute("SELECT id FROM source_articles WHERE split != 'train'")
    }
    assert not {a["id"] for a in index.articles} & held_out
    assert index.search(art["title"], k=3, exclude={art["id"]})[0].article["id"] != art["id"]


def test_reference_selection_budget_and_pins(with_profile):
    prof = profile.load(with_profile)
    index = search.build_index(with_profile)
    refs, cluster_idx = generate.select_references(
        with_profile, index, index.articles[0]["title"], prof, budget=100_000
    )
    roles = [r.role for r in refs]
    assert roles[0] == "related" and "recent" in roles
    assert cluster_idx in {c["index"] for c in prof["clusters"]}
    assert len({r.article["id"] for r in refs}) == len(refs)

    small, _ = generate.select_references(
        with_profile, index, index.articles[0]["title"], prof, budget=1
    )
    assert small == []

    pin = index.articles[-1]["id"]
    pinned, _ = generate.select_references(
        with_profile, index, "x", prof, budget=1, pinned=[(pin, ["structure"])]
    )
    assert [r.role for r in pinned] == ["pinned"]  # pins survive any budget
    system, user = generate.build_prompt(
        {"theme": "t", "purpose": "p", "audience": "a", "key_points": ["k"], "target_length": 300},
        pinned,
        None,
        None,
    )
    assert "構成・見出しの立て方" in user and "<profile>" not in user
    assert "参考記事について" in system

    held = with_profile.execute(
        "SELECT id FROM source_articles WHERE split = 'validation' LIMIT 1"
    ).fetchone()[0]
    with pytest.raises(ValueError, match="train"):
        generate.select_references(with_profile, index, "x", prof, pinned=[(held, [])])


def test_prompt_differs_with_profile(with_profile):
    prof = profile.load(with_profile)
    brief = {"theme": "t", "purpose": "p", "audience": "a", "key_points": ["k"], "target_length": 1}
    _, without = generate.build_prompt(brief, [], None, None)
    sys_with, with_ = generate.build_prompt(brief, [], prof, prof["clusters"][0]["index"])
    assert "<profile>" in with_ and "<profile>" not in without
    assert "文体プロファイル" in sys_with


def test_leak_check_flags_reference_terms():
    ref = "先週モンブランを食べた。Kyotoで田中さんと会った。"
    brief = {"theme": "旅行", "key_points": ["京都に行った"]}
    out = "京都でモンブランを食べ、田中さんと話した。Kyotoはいい。"
    assert leaks.leak_check(out, brief, [ref], set()) == ["kyoto", "モンブラン", "田中さん"]
    assert leaks.leak_check(out, brief, [ref], {"kyoto"}) == ["モンブラン", "田中さん"]
    # a plain output for the same brief that also says it: an ordinary word, not a leak
    assert leaks.leak_check(out, brief, [ref], set(), control="モンブラン") == [
        "kyoto",
        "田中さん",
    ]
    assert leaks.leak_check("関係ない文", brief, [ref], set()) == []


def test_generate_conditions_and_evaluate(with_profile):
    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(with_profile, provider)
    evaluation.run_baseline(with_profile, provider)
    for cond in generate.CONDITIONS:
        r = generate.run(with_profile, provider, condition=cond)
        assert r.done > 0 and not r.failed
        assert generate.run(with_profile, provider, condition=cond).done == 0  # cached
    rows = with_profile.execute(
        "SELECT condition, profile_version, references_json, checks FROM generation_runs"
        " WHERE condition != 'plain_llm'"
    ).fetchall()
    prof_id = profile.load(with_profile)["id"]
    for row in rows:
        assert (row["profile_version"] == prof_id) == (row["condition"] == "profile_rag")
        refs = json.loads(row["references_json"])
        assert refs and all(
            with_profile.execute(
                "SELECT split FROM source_articles WHERE id = ?", (r["id"],)
            ).fetchone()[0]
            == "train"
            for r in refs
        )
        assert "cluster" in json.loads(row["checks"])
    report = evaluation.evaluate(with_profile)
    assert set(report["summary"]) == {"plain_llm", "rag_only", "profile_rag", "human_other"}
    assert report["summary"]["profile_rag"]["leaked_terms"] is not None
    assert report["summary"]["plain_llm"]["leaked_terms"] is None


def test_profile_rag_needs_a_profile(clustered):
    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(clustered, provider)
    with pytest.raises(RuntimeError, match="build-profile"):
        generate.run(clustered, provider, condition="profile_rag")
    assert generate.run(clustered, provider, condition="rag_only").done > 0
