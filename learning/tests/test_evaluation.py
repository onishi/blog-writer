import json
from pathlib import Path

from bw import evaluation, features, llm
from bw.normalize import html_to_segments


def test_pipeline_with_fake_provider(loaded):
    provider = llm.FakeProvider()
    tasks = evaluation.make_eval_tasks(loaded, provider)
    assert tasks.done > 0 and not tasks.failed
    # eval tasks come only from validation articles
    splits = {
        r[0]
        for r in loaded.execute(
            "SELECT a.split FROM eval_tasks t JOIN source_articles a ON a.id = t.article_id"
        )
    }
    assert splits == {"validation"}
    # re-running skips finished work
    again = evaluation.make_eval_tasks(loaded, provider)
    assert again.done == 0 and again.skipped == tasks.done

    base = evaluation.run_baseline(loaded, provider)
    assert base.done == tasks.done - tasks.flagged
    assert evaluation.run_baseline(loaded, provider).done == 0

    report = evaluation.evaluate(loaded)
    assert set(report["summary"]) == {"plain_llm", "human_other"}
    for s in report["summary"].values():
        assert 0 <= s["overall"] <= 1
    stored = loaded.execute("SELECT COUNT(*) FROM evaluation_runs").fetchone()[0]
    assert stored == 1
    calls = loaded.execute("SELECT COUNT(*) FROM llm_calls").fetchone()[0]
    assert calls == tasks.done + base.done


def test_max_calls_budget(loaded):
    result = evaluation.make_eval_tasks(loaded, llm.FakeProvider(), max_calls=2)
    assert result.calls == 2 and result.done == 2


def test_failures_are_recorded_and_retried(loaded):
    class Flaky(llm.FakeProvider):
        def complete(self, req):
            raise llm.LLMError("boom")

    result = evaluation.make_eval_tasks(loaded, Flaky())
    assert result.done == 0 and result.failed
    assert loaded.execute("SELECT COUNT(*) FROM job_failures").fetchone()[0] == len(result.failed)
    retry = evaluation.make_eval_tasks(loaded, llm.FakeProvider())
    assert retry.done == len(result.failed)


def test_leakage_score():
    original = "今日は近所のパン屋でクロワッサンを買って、公園のベンチで食べた。"
    copied = {"theme": "", "purpose": "", "key_points": [original]}
    paraphrased = {"theme": "パン屋", "purpose": "体験共有", "key_points": ["購入", "公園で食事"]}
    assert evaluation.leakage_score(copied, original) == 1.0
    assert evaluation.leakage_score(paraphrased, original) == 0.0


def test_endings_and_distance():
    assert features.ending_class("今日は晴れでした。") == "polite_past"
    assert features.ending_class("これは本だ。") == "da"
    assert features.ending_class("行ってきた！") == "past"
    a = features.extract(html_to_segments("<p>今日は晴れです。明日も晴れます。</p>"))
    b = features.extract(html_to_segments("<p>今日は晴れだ。明日も晴れるだろう。</p>"))
    assert features.distance(a, a)["overall"] == 0
    assert features.distance(a, b)["endings_js"] > 0.9


def test_replay_provider_roundtrip(tmp_path):
    req = llm.LLMRequest(
        purpose="eval_task", prompt_version="v", system="s", user="u", metadata={"title": "t"}
    )
    rec = llm.RecordingProvider(llm.FakeProvider("m"), tmp_path)
    first = rec.complete(req)
    replayed = llm.ReplayProvider(tmp_path, "m").complete(req)
    assert replayed == first


def test_schema_file_matches_code():
    path = Path(__file__).resolve().parents[2] / "packages" / "schema" / "eval-task.schema.json"
    schema = json.loads(path.read_text(encoding="utf-8"))
    brief = schema["properties"]["brief"]
    for key, spec in evaluation.EVAL_TASK_SCHEMA["properties"].items():
        assert brief["properties"][key] == spec
    assert set(evaluation.EVAL_TASK_SCHEMA["required"]) <= set(brief["required"])


def test_short_articles_are_skipped(loaded):
    result = evaluation.make_eval_tasks(loaded, llm.FakeProvider(), min_chars=10**6)
    assert result.done == 0 and result.too_short > 0
