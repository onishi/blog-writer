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


def test_new_profile_is_a_draft_while_one_is_active(with_profile):
    first = profile.load(with_profile)
    second = profile.build(with_profile, None, min_chars=100)
    assert second["version"] == 2 and second["status"] == "draft"
    assert profile.load(with_profile, first["id"])["status"] == "active"
    assert profile.load(with_profile)["id"] == first["id"]
    assert all(r["source"] == "stats" for r in second["rules"])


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


def test_mask_facts_hides_names_places_numbers():
    text = "id:chris4403 と田中さんで京都府南丹市園部町へ。2019年にモンブランとビールを買った。"
    brief = {"theme": "田んぼ", "key_points": ["ビールがうまい"]}
    out = leaks.mask_facts(text, brief, {"モンブラン"})
    assert "chris4403" not in out and "田中" not in out and "南丹" not in out and "2019" not in out
    assert "モンブラン" in out  # the author's common word
    assert "ビール" in out  # in the brief
    assert "〇〇〇〇" not in out  # adjacent masks collapse
    assert out.startswith("〇〇 と〇〇で〇〇へ。〇〇年に")


def test_same_series_titles():
    assert generate.same_series(
        "生命賛歌！田んぼの学校収穫編に参加してきました", "田んぼの学校で田植え体験してきました"
    )
    assert generate.same_series("YAPC::Asia 2015 で話しました", "YAPC::Kyoto に行った")
    assert not generate.same_series("猫を飼いました", "犬を飼いました")
    assert not generate.same_series("北海道に行った", "北海道で食べた")  # 3-char overlap only
    theme = "宝酒造主催「田んぼの学校」収穫編と、2025年の振り返り、エンジニアの話"
    assert generate.theme_series("田んぼの学校で田植え体験してきました", theme)
    assert not generate.theme_series("2024年振り返り", theme)
    assert not generate.theme_series("エンジニアブロガー祭り", theme, {"エンジニア"})
    assert not generate.same_series("行ってきました", "書いてきました")  # hiragana only


def test_references_hold_one_per_series(with_profile):
    prof = profile.load(with_profile)
    index = search.build_index(with_profile)
    refs, _ = generate.select_references(
        with_profile, index, index.articles[0]["title"], prof, budget=100_000
    )
    titles = [r.article["title"] for r in refs]
    for i, a in enumerate(titles):
        assert not any(generate.same_series(a, b) for b in titles[i + 1 :])
    brief = {"theme": "t", "purpose": "p", "audience": "a", "key_points": ["k"], "target_length": 1}
    system, user = generate.build_prompt(brief, refs[:1], None, None, common=set())
    body = refs[0].article["normalized_body"]
    assert "〇〇 は固有名詞や数字を伏せた箇所" in system
    assert leaks.mask_facts(generate.excerpt(body), brief, set()) in user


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
        assert (row["profile_version"] == prof_id) == (
            row["condition"] in generate.PROFILE_CONDITIONS
        )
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
    assert set(report["summary"]) == {"plain_llm", "human_other", *generate.CONDITIONS}
    assert report["summary"]["profile_rag"]["leaked_terms"] is not None
    assert report["summary"]["plain_llm"]["leaked_terms"] is None


def test_profile_rag_needs_a_profile(clustered):
    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(clustered, provider)
    with pytest.raises(RuntimeError, match="build-profile"):
        generate.run(clustered, provider, condition="profile_rag")
    assert generate.run(clustered, provider, condition="rag_only").done > 0


def test_leave_one_out_tasks_never_see_their_article(with_profile):
    provider = llm.FakeProvider()
    loo = evaluation.make_eval_tasks(with_profile, provider, source="train-loo", min_chars=100)
    assert loo.done > 0 and not loo.failed
    val = evaluation.make_eval_tasks(with_profile, provider)
    assert val.dataset_id != loo.dataset_id
    rows = with_profile.execute(
        "SELECT a.split FROM eval_tasks t JOIN source_articles a ON a.id = t.article_id"
        " WHERE t.dataset_id = ?",
        (loo.dataset_id,),
    ).fetchall()
    assert {r[0] for r in rows} == {"train"}
    # the same sample every time
    again = evaluation.make_eval_tasks(with_profile, provider, source="train-loo", min_chars=100)
    assert again.done == 0 and again.skipped == loo.done

    for cond in generate.CONDITIONS:
        generate.run(with_profile, provider, condition=cond, dataset_id=loo.dataset_id)
    gens = with_profile.execute(
        "SELECT t.article_id, g.references_json FROM generation_runs g"
        " JOIN eval_tasks t ON t.id = g.target_id WHERE t.dataset_id = ?",
        (loo.dataset_id,),
    ).fetchall()
    assert gens
    for g in gens:
        assert g["article_id"] not in {r["id"] for r in json.loads(g["references_json"])}

    report = evaluation.evaluate(with_profile, dataset_id=loo.dataset_id)
    # human_other compares with other articles, never the article itself (distance 0)
    run = with_profile.execute(
        "SELECT results FROM evaluation_runs WHERE id = ?", (report["id"],)
    ).fetchone()[0]
    assert all(t["conditions"]["human_other"]["overall"] > 0 for t in json.loads(run))


def test_render_drops_rules_resting_on_the_excluded_article(with_profile):
    prof = profile.load(with_profile)
    rule = next(r for r in prof["rules"] if r["source"] == "llm" and r["layer"] == "global")
    target = next(e["article_id"] for e in rule["evidence"] if e["article_id"])
    assert profile.rests_on(rule, target)
    assert rule["text"] in profile.render(prof)
    assert rule["text"] not in profile.render(prof, exclude_article=target)
    assert rule["text"] in profile.render(prof, exclude_article="other")


def test_render_modes(with_profile):
    prof = profile.load(with_profile)
    listed = profile.render(prof)
    assert all(c["name"] in listed for c in prof["clusters"])
    assert "モードを一つ選び" in listed
    one = profile.render(prof, prof["clusters"][0]["index"])
    assert prof["clusters"][0]["name"] in one and "モードを一つ選び" not in one
    # mode-dependent habits (polite share etc.) are not stated globally when modes exist
    global_part = one.split("## 今回の書き方のモード")[0]
    assert "敬体の割合" not in global_part
    member = prof["clusters"][0]["member_ids"][0]
    assert generate.mode_of(prof, member) == prof["clusters"][0]["index"]
    assert generate.mode_of(prof, "nope") is None


def test_judge_blind_rounds_and_report(with_profile):
    from bw import judge

    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(with_profile, provider)
    evaluation.run_baseline(with_profile, provider)
    for cond in generate.CONDITIONS:
        generate.run(with_profile, provider, condition=cond)
    seen = []

    class Spy(llm.FakeProvider):
        def complete(self, req):
            seen.append(req.system + req.user)
            return super().complete(req)

    r = judge.run(with_profile, Spy(), rounds=2)
    assert r.done > 0 and not r.failed and r.done % 2 == 0
    assert judge.run(with_profile, provider, rounds=2).done == 0  # resumes, nothing left
    # condition names never reach the judge
    assert seen and not any(c in t for t in seen for c in ("plain_llm", "rag_only", "profile"))
    rep = judge.report(with_profile)
    assert set(rep["summary"]) == {"plain_llm", *generate.CONDITIONS}
    assert all(1 <= s["rank"] <= 4 for s in rep["summary"].values())
    assert sum(s["first"] for s in rep["summary"].values()) == pytest.approx(1.0)
    assert rep["id"].startswith("eval")


def test_judge_orders_differ_between_rounds():
    from bw import judge

    conds = ["a", "b", "c", "d"]
    first = judge.order_for("task_x", 0, conds)
    assert sorted(first) == conds
    assert judge.order_for("task_x", 1, conds) == list(reversed(first))
    assert judge.order_for("task_x", 0, conds) == first


def test_judge_rejects_answers_with_wrong_labels():
    from bw import judge

    cands = [{"label": "A", "condition": "x"}, {"label": "B", "condition": "y"}]
    good = {
        "candidates": [
            {"label": lbl, **dict.fromkeys(judge.CRITERIA, 3), "fabricated": [], "reason": ""}
            for lbl in "AB"
        ],
        "ranking": ["B", "A"],
    }
    assert judge._map_labels(good, cands)["ranking"] == ["y", "x"]
    with pytest.raises(ValueError):
        judge._map_labels({**good, "ranking": ["A"]}, cands)


def test_blind_export_and_import(with_profile, tmp_path):
    from bw import blind, cli, judge

    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(with_profile, provider)
    evaluation.run_baseline(with_profile, provider)
    for cond in generate.CONDITIONS:
        generate.run(with_profile, provider, condition=cond)

    page, n = blind.export(with_profile)
    assert n > 0 and page.startswith("<!DOCTYPE html>")
    # the page names generations, never conditions
    assert not any(c in page for c in ("plain_llm", "rag_only", "profile_rag"))
    data = blind.collect(with_profile)
    assert "</script" not in json.dumps(data).replace("</", "<\\/")

    # answer the first task: candidates in reverse label order, B marked as fabricated
    t = data["tasks"][0]
    ranking = [c["generation_id"] for c in reversed(t["candidates"])]
    answers = {
        "version": blind.HUMAN_VERSION,
        "dataset_id": data["dataset_id"],
        "answers": [
            {
                "task_id": t["task_id"],
                "ranking": ranking,
                "labels": {c["generation_id"]: c["label"] for c in t["candidates"]},
                "fabricated": [t["candidates"][1]["generation_id"]],
                "notes": {ranking[0]: "いちばん自分っぽい"},
            }
        ],
    }
    assert blind.import_answers(with_profile, answers)["stored"] == 1
    assert blind.import_answers(with_profile, answers)["skipped"] == 1  # same file again
    rep = judge.report(with_profile, rubric_version=blind.HUMAN_VERSION)
    assert rep["judgments"] == 1 and rep["models"] == ["human"]
    assert sum(s["fabricated"] for s in rep["summary"].values()) == 1
    assert all("overall" not in s for s in rep["summary"].values())  # ranks, no scores
    # the LLM report does not mix in the author's answers
    assert judge.report(with_profile, store=False)["judgments"] == 0

    bad = json.loads(json.dumps(answers))
    bad["answers"][0]["ranking"][0] = "gen_unknown"
    with pytest.raises(ValueError, match="does not have"):
        blind.import_answers(with_profile, bad)

    path = tmp_path / "answers.json"
    path.write_text(json.dumps(answers), encoding="utf-8")
    out = tmp_path / "blind.html"
    assert (
        cli.cmd_blind_export(
            cli.build_parser().parse_args(["blind-export", "--out", str(out)]), with_profile
        )
        == 0
    )
    assert out.exists()
    assert (
        cli.cmd_blind_import(
            cli.build_parser().parse_args(["blind-import", str(path)]), with_profile
        )
        == 0
    )


def test_write_from_own_brief(with_profile, tmp_path, capsys):
    from bw import cli

    provider = llm.FakeProvider()
    prof = profile.load(with_profile)
    brief = generate.make_brief("ぬか漬け", ["始めたきっかけ", "", "続けるコツ"])
    assert brief["key_points"] == ["始めたきっかけ", "続けるコツ"]
    assert brief["purpose"] == "（指定なし）"

    w = generate.write(with_profile, provider, brief)
    assert w.text and not w.cached and w.references
    again = generate.write(with_profile, provider, brief)
    assert again.cached and again.generation_id == w.generation_id
    anew = generate.write(with_profile, provider, brief, again=True)
    assert not anew.cached and anew.generation_id != w.generation_id
    row = with_profile.execute(
        "SELECT condition, target_type, checks FROM generation_runs WHERE id = ?",
        (w.generation_id,),
    ).fetchone()
    assert (row["condition"], row["target_type"]) == ("profile_rag", "brief")
    assert json.loads(row["checks"])["brief"] == brief

    mode = prof["clusters"][0]["index"]
    pin = search.build_index(with_profile).articles[-1]["id"]
    m = generate.write(with_profile, provider, brief, mode=mode, pinned=[(pin, ["mood"])])
    assert m.references[0].role == "pinned" and m.references[0].aspects == ["mood"]
    assert (
        with_profile.execute(
            "SELECT condition FROM generation_runs WHERE id = ?", (m.generation_id,)
        ).fetchone()[0]
        == "profile_rag_mode"
    )
    plain = generate.write(with_profile, provider, brief, use_profile=False)
    assert (
        with_profile.execute(
            "SELECT condition FROM generation_runs WHERE id = ?", (plain.generation_id,)
        ).fetchone()[0]
        == "rag_only"
    )

    with pytest.raises(ValueError, match="aspects"):
        generate.write(with_profile, provider, brief, pinned=[(pin, ["colour"])])
    with pytest.raises(ValueError, match="mode"):
        generate.write(with_profile, provider, brief, mode=99)
    with pytest.raises(ValueError, match="theme"):
        generate.make_brief(" ", [])

    out = tmp_path / "a.md"
    args = cli.build_parser().parse_args(
        [
            "write",
            "--theme",
            "ぬか漬け",
            "--point",
            "きっかけ",
            "--pin",
            f"{pin}:structure",
            "--out",
            str(out),
        ]
    )
    assert cli.cmd_write(args, with_profile) == 0
    assert out.read_text(encoding="utf-8").strip()
    assert "references: pinned:" in capsys.readouterr().err


def test_similar_in_style_and_write_like(with_profile, capsys):
    from bw import cli

    arts = search.build_index(with_profile, min_chars=style.DEFAULT_MIN_CHARS).articles
    target = arts[0]["id"]
    sims = cluster.similar(with_profile, target, k=3)
    assert sims and target not in {s.article["id"] for s in sims}
    assert [s.distance for s in sims] == sorted(s.distance for s in sims)
    with pytest.raises(ValueError, match="learning article"):
        cluster.similar(with_profile, "art_missing")

    brief = generate.make_brief("ぬか漬け", ["きっかけ"])
    w = generate.write(with_profile, llm.FakeProvider(), brief, like=(target, ["structure"]))
    pinned = [r for r in w.references if r.role == "pinned"]
    assert pinned[0].article["id"] == target
    assert {r.article["id"] for r in pinned[1:]} <= {s.article["id"] for s in sims}
    assert all(r.aspects == ["structure"] for r in pinned)
    titles = [r.article["title"] for r in pinned]
    assert not any(generate.same_series(titles[0], t) for t in titles[1:])

    assert cli.cmd_similar(cli.build_parser().parse_args(["similar", target]), with_profile) == 0
    assert "(art_" in capsys.readouterr().out


def test_trace_generation_to_its_sources(with_profile, capsys):
    from bw import cli, judge

    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(with_profile, provider)
    evaluation.run_baseline(with_profile, provider)
    for cond in generate.CONDITIONS:
        generate.run(with_profile, provider, condition=cond)
    judge.run(with_profile, provider, rounds=1)
    gen_id = with_profile.execute(
        "SELECT id FROM generation_runs WHERE condition = 'profile_rag_mode' LIMIT 1"
    ).fetchone()[0]
    t = generate.trace(with_profile, gen_id)
    assert t["original"]["id"] and t["brief"]["theme"]
    assert t["references"] and t["profile"]["rules"]
    # mode given: only that cluster's rules besides the global ones; else every cluster's
    scopes = {r["scope"] for r in t["profile"]["rules"] if r["layer"] == "cluster"}
    if t["mode"] is not None:
        assert scopes <= {f"cluster:{t['mode']}"}
    else:
        assert len(scopes) > 1
    llm_rules = [r for r in t["profile"]["rules"] if r["source"] == "llm"]
    assert any(e["title"] for r in llm_rules for e in r["evidence"])
    assert t["judgments"] and 1 <= t["judgments"][0]["rank"] <= t["judgments"][0]["of"]

    w = generate.write(with_profile, provider, generate.make_brief("ぬか漬け", ["きっかけ"]))
    assert generate.trace(with_profile, w.generation_id)["brief"]["theme"] == "ぬか漬け"
    with pytest.raises(ValueError, match="no generation"):
        generate.trace(with_profile, "gen_missing")

    args = cli.build_parser().parse_args(["show", gen_id, "--output", "-v"])
    assert cli.cmd_show(args, with_profile) == 0
    out = capsys.readouterr().out
    assert "references:" in out and "<-" in out and t["output"][:20] in out


def test_references_leave_out_the_brief_series(with_profile):
    prof = profile.load(with_profile)
    index = search.build_index(with_profile)
    top = index.articles[0]["title"] + "について"
    refs, _ = generate.select_references(with_profile, index, top, prof, budget=100_000)
    assert any(generate.theme_series(r.article["title"], top) for r in refs)
    refs, _ = generate.select_references(with_profile, index, top, prof, budget=100_000, theme=top)
    assert refs and not any(generate.theme_series(r.article["title"], top) for r in refs)


def test_import_staged_runs(with_profile):
    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(with_profile, provider)
    evaluation.run_baseline(with_profile, provider)
    task = with_profile.execute("SELECT * FROM eval_tasks ORDER BY id").fetchone()
    ref = with_profile.execute("SELECT id FROM source_articles WHERE split = 'train'").fetchone()
    line = {
        "task_id": task["id"],
        "article_id": task["article_id"],
        "condition": "staged",
        "model": "gemini-x",
        "profile_id": profile.load(with_profile)["id"],
        "prompt_version": "plan-1+render-3,outline-1+render-3,body-2+render-3",
        "input_hash": "h1",
        "references": [{"id": ref["id"], "role": "related"}],
        "plan": {"title": "t"},
        "output": "## 見出し\n\n書いた本文です。",
    }
    assert evaluation.import_runs(with_profile, [line]) == {"added": 1, "skipped": 0}
    assert evaluation.import_runs(with_profile, [line]) == {"added": 0, "skipped": 1}
    report = evaluation.evaluate(with_profile)
    assert report["summary"]["staged"]["n"] == 1
    assert report["summary"]["staged"]["leaked_terms"] is not None

    bad = [
        {**line, "condition": "profile_rag"},  # only conditions the CLI does not make
        {**line, "task_id": "task_nope"},
        {**line, "article_id": ref["id"]},
        {**line, "profile_id": "prof_nope"},
        {**line, "references": [{"id": task["article_id"], "role": "related"}]},
        {**line, "output": " "},
    ]
    for b in bad:
        with pytest.raises(ValueError):
            evaluation.import_runs(with_profile, [{**b, "input_hash": "h2"}])
