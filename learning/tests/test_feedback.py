"""Phase 7: pulling feedback (retries, removals) and learning preferences from it."""

import json

import pytest

from bw import feedback, llm, profile

FIRST = (
    "書き出しです。\n\nとてもとても長くて回りくどい説明をここでしてしまっています。\n\n二段目。\n"
)
FINAL = "書き出しです。\n\n短い説明。\n\n二段目を指示で直した。\n"


def payload(draft="dr_1", title="直したタイトル", instruction="段落の終わりを言い切りにする"):
    """A feedback-1 snapshot: a generated body, an edit, then a kept partial revision."""
    return {
        "format": "feedback-1",
        "draft_id": draft,
        "brief": {"theme": "テーマ"},
        "title": title,
        "completed": {"body": "v3", "at": "2026-12-11T00:00:00Z"},
        "versions": [
            {
                "id": "p1",
                "kind": "plan",
                "approved": True,
                "content": {"title": "AI のタイトル"},
                "parent_id": None,
                "generation_id": "g0",
                "revision": None,
            },
            {
                "id": "v1",
                "kind": "body",
                "approved": False,
                "content": {"markdown": FIRST},
                "parent_id": None,
                "generation_id": "g1",
                "revision": None,
            },
            {
                "id": "v2",
                "kind": "body",
                "approved": False,
                "content": {"markdown": "書き出しです。\n\n短い説明。\n\n二段目。\n"},
                "parent_id": "v1",
                "generation_id": None,
                "revision": None,
            },
            {
                "id": "v3",
                "kind": "body",
                "approved": True,
                "content": {"markdown": FINAL},
                "parent_id": "v2",
                "generation_id": "g2",
                "revision": {"from": "v2", "start": 2, "end": 3, "instruction": instruction},
            },
            # a revision the author did not keep: not evidence
            {
                "id": "v4",
                "kind": "body",
                "approved": False,
                "content": {"markdown": "書き出しです。\n\n短い説明。\n\n却下された。\n"},
                "parent_id": "v2",
                "generation_id": "g3",
                "revision": {
                    "from": "v2",
                    "start": 2,
                    "end": 3,
                    "instruction": "使われなかった指示",
                },
            },
        ],
        "events": [],
        "metrics": {},
    }


class Service:
    """The writing service's sync API, in memory; fail_ack makes the acknowledgement fail."""

    def __init__(self, rows):
        self.rows, self.acked, self.fail_ack, self.calls = rows, 0, False, 0

    def call(self, method, path, body=None):
        self.calls += 1
        if method == "POST":
            if self.fail_ack:
                raise RuntimeError("network")
            self.acked = body["cursor"]
            return {"cursor": self.acked, "pending": 0}
        after = int(path.split("after=")[1].split("&")[0])
        limit = int(path.split("limit=")[1])
        rest = [r for r in self.rows if r["seq"] > after]
        page = rest[:limit]
        return {
            "events": page,
            "cursor": page[-1]["seq"] if page else after,
            "more": len(rest) > limit,
        }


def ev(seq, type_, draft="dr_1", p=None):
    return {
        "seq": seq,
        "id": f"fe_{seq}",
        "draft_id": draft,
        "type": type_,
        "payload": p,
        "created_at": "2026-12-11",
    }


def test_pull_pages_dedupes_and_resumes(conn):
    svc = Service(
        [
            ev(1, "complete", p=payload()),
            ev(2, "complete", "dr_2", payload("dr_2")),
            ev(3, "exclude", "dr_2"),
        ]
    )
    r = feedback.pull(conn, svc, limit=2)
    assert r == {"added": 3, "pages": 2, "cursor": 3, "ack": {"cursor": 3, "pending": 0}}
    st = feedback.drafts_status(conn)
    assert st["usable"] == 1 and st["excluded"] == 1
    # a retried pull from an older cursor (e.g. the cursor was not saved) adds nothing
    feedback.store(conn, svc.rows, 3)
    assert conn.execute("SELECT COUNT(*) FROM feedback_events").fetchone()[0] == 3
    # an acknowledgement that fails does not lose the rows; the next pull goes on from the cursor
    svc.rows.append(ev(4, "include", "dr_2"))
    svc.fail_ack = True
    r = feedback.pull(conn, svc)
    assert r["added"] == 1 and "error" in r["ack"]
    assert feedback.drafts_status(conn)["usable"] == 2


def test_ratings_follow_the_completion(conn):
    rate = {"score": 4, "note": "らしい", "artifact_id": "wm_1", "body": "v3"}
    rows = [ev(1, "complete", p=payload()), ev(2, "rate", p=rate)]
    feedback.store(conn, rows, 2)
    st = feedback.drafts_status(conn)
    assert st["rated"] == 1 and st["rating_mean"] == 4
    r = conn.execute("SELECT rating, rating_note FROM feedback_drafts").fetchone()
    assert tuple(r) == (4, "らしい")
    feedback.store(conn, [ev(3, "rate", p=None)], 3)  # taken back
    assert feedback.drafts_status(conn)["rated"] == 0
    feedback.store(conn, [ev(4, "rate", p=rate), ev(5, "uncomplete")], 5)
    assert conn.execute("SELECT rating FROM feedback_drafts").fetchone()[0] is None


def test_a_page_and_its_cursor_are_saved_together(conn, monkeypatch):
    svc = Service([ev(1, "complete", p=payload()), ev(2, "bogus")])
    with pytest.raises(feedback.FeedbackError):
        feedback.pull(conn, svc)
    # the failing page was rolled back as a whole, cursor included
    assert feedback.cursor(conn) == 0
    assert conn.execute("SELECT COUNT(*) FROM feedback_events").fetchone()[0] == 0


def test_edits_use_only_what_the_author_kept(conn):
    e = feedback.edits(payload())
    assert e["pairs"] and all(p["before"] != p["after"] for p in e["pairs"])
    assert [r["instruction"] for r in e["revisions"]] == ["段落の終わりを言い切りにする"]
    assert e["title"] == {"before": "AI のタイトル", "after": "直したタイトル"}


def learn(conn, rows):
    feedback.pull(conn, Service(rows))
    return feedback.learn(conn, llm.FakeProvider())


def test_learns_candidates_and_filters_facts_one_off_and_made_up(conn):
    r = learn(conn, [ev(1, "complete", p=payload(instruction="この段落を短くする"))])
    texts = {p["text"]: p for p in feedback.listing(conn, "pending")}
    assert "回りくどい言い方を短くする" in texts and "タイトルは短くする" in texts
    assert "この段落を短くする" not in texts  # only for this article
    assert "回数を正しく書く" not in texts  # a fact correction
    assert "存在しない根拠" not in texts  # its quotes are not in the texts
    assert "使われなかった指示" not in texts  # a revision the author did not keep
    assert r["created"] == 2
    kept = json.loads(conn.execute("SELECT kept FROM feedback_extractions").fetchone()[0])
    assert {d["dropped"] for d in kept["dropped"]} == {
        "only for this article",
        "a fact correction is not a style preference",
        "no evidence found in the texts",
    }


def test_merges_across_articles_and_forgets_removed_drafts(conn):
    rows = [ev(1, "complete", "dr_1", payload("dr_1")), ev(2, "complete", "dr_2", payload("dr_2"))]
    learn(conn, rows)
    by = {p["text"]: p for p in feedback.listing(conn, "pending")}
    assert by["回りくどい言い方を短くする"]["drafts"] == 2  # one candidate, evidence from both
    explicit = by["段落の終わりを言い切りにする"]
    assert explicit["explicit"] == 2
    # learning again changes nothing
    assert feedback.learn(conn, llm.FakeProvider())["created"] == 0

    pid = by["回りくどい言い方を短くする"]["id"]
    feedback.decide(conn, pid, "approve")
    # deleting one article keeps the candidate (the other still backs it) ...
    rows.append(ev(3, "delete", "dr_1"))
    learn(conn, rows)
    assert feedback.get(conn, pid)["status"] == "approved"
    assert {e["draft_id"] for e in feedback.get(conn, pid)["evidence"]} == {"dr_2"}
    assert not conn.execute("SELECT 1 FROM feedback_extractions WHERE draft_id = 'dr_1'").fetchone()
    # ... and taking back the other's completion leaves it without evidence: disabled
    rows.append(ev(4, "uncomplete", "dr_2"))
    r = learn(conn, rows)
    assert r["disabled"] == 1 and feedback.get(conn, pid)["status"] == "disabled"
    assert feedback.listing(conn, "pending") == []  # pending ones without evidence are gone
    with pytest.raises(feedback.FeedbackError):
        feedback.decide(conn, pid, "enable")


def test_approve_edit_conflict_and_export(conn):
    learn(conn, [ev(1, "complete", p=payload(instruction="段落の終わりを長くする"))])
    learn(
        conn,
        [
            ev(1, "complete", p=payload(instruction="段落の終わりを長くする")),
            ev(2, "complete", "dr_2", payload("dr_2", instruction="段落の終わりを短くする")),
        ],
    )
    by = {p["text"]: p for p in feedback.listing(conn, "pending")}
    long_, short = by["段落の終わりを長くする"], by["段落の終わりを短くする"]
    assert short["conflicts"] == [long_["id"]]
    feedback.decide(conn, long_["id"], "approve")
    with pytest.raises(feedback.FeedbackError, match="conflicts"):
        feedback.decide(conn, short["id"], "approve")
    feedback.decide(conn, short["id"], "approve", text="段落の終わりは短く言い切る", replace=True)
    assert feedback.get(conn, long_["id"])["status"] == "disabled"
    out = feedback.approved(conn)
    assert [p["text"] for p in out] == ["段落の終わりは短く言い切る"]
    assert out[0]["source_event_ids"] == ["fe_2"]
    hist = [h["action"] for h in feedback.get(conn, short["id"])["history"]]
    assert hist == ["create", "approve"]
    # rollback: disable, enable
    feedback.decide(conn, short["id"], "disable")
    assert feedback.approved(conn) == []
    feedback.decide(conn, short["id"], "enable")
    assert len(feedback.approved(conn)) == 1


def test_approved_preferences_reach_the_profile_prompt(loaded):
    conn = loaded
    from bw import cluster, style

    provider = llm.FakeProvider()
    style.extract(conn, provider, min_chars=100)
    cluster.run(conn, provider)
    profile.build(conn, provider)
    assert profile.PREFERENCES_HEAD not in profile.render(profile.load(conn))
    learn(conn, [ev(1, "complete", p=payload())])
    pid = feedback.listing(conn, "pending")[0]["id"]
    feedback.decide(conn, pid, "approve")
    text = profile.render(profile.load(conn))
    assert profile.PREFERENCES_HEAD in text
    assert feedback.get(conn, pid)["text"] in text


def test_compare_runs_says_whether_the_candidate_is_not_worse(conn):
    from bw import evaluation

    def run(n, pairs, leak=0):
        results = [
            {
                "conditions": {
                    "staged": {"overall": a, "leaked_terms": []},
                    "staged_pref": {"overall": b, "leaked_terms": ["x"] * leak},
                }
            }
            for a, b in pairs
        ]
        conn.execute(
            "INSERT INTO evaluation_runs"
            " (id, dataset_id, configuration, metrics, results, created_at)"
            " VALUES (?, 'ds', '{}', '{}', ?, ?)",
            (f"eval_{n}", json.dumps(results), f"2026-12-11T0{n}"),
        )
        conn.commit()

    conn.execute(
        "INSERT INTO eval_datasets (id, split, split_version, prompt_version, model, created_at)"
        " VALUES ('ds', 'validation', 's1', 'p1', 'm', '2026-12-11')"
    )
    run(1, [(0.30, 0.29), (0.40, 0.40)])
    r = evaluation.compare_conditions(conn, "staged", "staged_pref", "ds")
    assert r["tasks"] == 2 and r["not_worse"] and r["diff"] < 0
    run(2, [(0.30, 0.35), (0.40, 0.46)])  # the newest evaluation counts: worse
    assert not evaluation.compare_conditions(conn, "staged", "staged_pref", "ds")["not_worse"]
    run(3, [(0.30, 0.30)], leak=2)  # as close, but leaks more
    assert not evaluation.compare_conditions(conn, "staged", "staged_pref", "ds")["not_worse"]
    with pytest.raises(ValueError):
        evaluation.compare_conditions(conn, "staged", "plain_llm", "ds")


def test_scope_limits_a_preference_to_a_mode_and_an_era(conn):
    p = payload()
    p["options"] = {"mode": 1, "years": None}
    learn(conn, [ev(1, "complete", p=p)])
    pid = feedback.listing(conn, "pending")[0]["id"]
    eras = ["2011-2019", "2022-2026"]
    assert feedback.where(conn, pid, eras, "2022-2026") == {
        "modes": {1: 1},
        "eras": {"2022-2026": 1},
    }
    with pytest.raises(feedback.FeedbackError, match="no writing mode"):
        feedback.set_scope(conn, pid, 5, None, [0, 1], eras)
    with pytest.raises(feedback.FeedbackError, match="no era"):
        feedback.set_scope(conn, pid, None, "1999-2000", [0, 1], eras)
    feedback.set_scope(conn, pid, 1, "2022-2026", [0, 1], eras)
    feedback.decide(conn, pid, "approve")
    out = feedback.approved(conn)[0]
    assert (out["mode"], out["era"]) == (1, "2022-2026")
    assert feedback.get(conn, pid)["history"][-2]["action"] == "scope"
    # back to every article: the exported line has no mode / era
    feedback.set_scope(conn, pid, None, None, [0, 1], eras)
    assert "mode" not in feedback.approved(conn)[0] and "era" not in feedback.approved(conn)[0]


def test_draft_mode_falls_back_to_the_body_generation():
    assert feedback.draft_mode({"options": {"mode": 2}}) == 2
    gens = [{"kind": "plan", "cluster": 0}, {"kind": "body", "cluster": 1}]
    assert feedback.draft_mode({"options": {"mode": None}, "generations": gens}) == 1
    assert feedback.draft_mode({"generations": [{"kind": "body", "cluster": None}]}) is None


def test_scoped_preferences_in_the_profile_prompt():
    prof = {
        "current_era": "2022-2026",
        "eras": {"2011-2019": {}, "2022-2026": {}},
        "clusters": [{"index": 0, "name": "技術"}, {"index": 1, "name": "日記"}],
        "preferences": [
            {"text": "全部", "mode": None, "era": None},
            {"text": "技術だけ", "mode": 0, "era": None},
            {"text": "昔だけ", "mode": None, "era": "2011-2019"},
            {"text": "今の日記", "mode": 1, "era": "2022-2026"},
        ],
    }
    assert profile.preference_lines(prof, 0) == ["- 全部", "- 技術だけ"]
    assert profile.preference_lines(prof, 1) == ["- 全部", "- 今の日記"]
    assert profile.preference_lines(prof, None) == [
        "- 全部",
        "- （「技術」で書くとき）技術だけ",
        "- （「日記」で書くとき）今の日記",
    ]
    assert profile.preference_lines(prof, 0, (2012, 2014)) == ["- 全部", "- 技術だけ", "- 昔だけ"]
    # an old artifact's plain texts still read
    assert profile.preference_lines({**prof, "preferences": ["文字列"]}, None) == ["- 文字列"]


class Screen:
    """The service's side of the screen: decisions waiting, then what the local side sent."""

    def __init__(self, decisions):
        self.decisions = decisions
        self.acked = None
        self.pushed = None

    def call(self, method, path, body=None):
        if (method, path) == ("GET", "/sync/preference-decisions"):
            return {"decisions": self.decisions}
        if (method, path) == ("POST", "/sync/preference-decisions/ack"):
            self.acked = body["results"]
            return {"acked": len(body["results"])}
        assert (method, path) == ("PUT", "/sync/preferences")
        self.pushed = body["candidates"]
        return {"candidates": len(body["candidates"])}


def test_sync_screen_applies_decisions_and_pushes_the_candidates(conn):
    learn(conn, [ev(1, "complete", p=payload())])
    a, b = (p["id"] for p in feedback.listing(conn, "pending")[:2])
    d = lambda i, pid, action, **kw: {  # noqa: E731
        "id": f"pd_{i}",
        "preference_id": pid,
        "action": action,
        "text": kw.get("text"),
        "mode": kw.get("mode"),
        "era": kw.get("era"),
        "replace": 0,
    }
    screen = Screen(
        [
            d(1, a, "approve", text="画面で直した文面"),
            d(2, a, "scope", era="2022-2026"),
            d(3, b, "scope", mode=7),
            d(4, b, "reject"),
        ]
    )
    r = feedback.sync_screen(conn, screen, [0, 1], ["2011-2019", "2022-2026"], "2022-2026")
    assert r["applied"] == 3 and [f["id"] for f in r["failed"]] == ["pd_3"]
    assert [x["result"] for x in screen.acked][:2] == ["ok", "ok"]
    assert "no writing mode 7" in screen.acked[2]["result"]
    got = feedback.get(conn, a)
    assert (got["status"], got["text"], got["era"]) == ("approved", "画面で直した文面", "2022-2026")
    assert feedback.get(conn, b)["status"] == "rejected"
    sent = {c["id"]: c for c in screen.pushed}
    assert sent[a]["status"] == "approved" and sent[a]["era"] == "2022-2026"
    assert sent[a]["detail"]["evidence"] and sent[a]["detail"]["drafts"] == 1
    json.dumps(screen.pushed)  # it goes over HTTP
