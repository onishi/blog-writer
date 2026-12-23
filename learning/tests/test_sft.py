import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from bw import evaluation, llm, sft
from bw.cli import main


@pytest.fixture
def small_loo(monkeypatch):
    # the sample has 12 train articles long enough; keep 4 back so the rest can be tuned on
    monkeypatch.setattr(evaluation, "DEFAULT_LOO_LIMIT", 4)


def _train_split(conn, ids):
    return {
        r[0]
        for r in conn.execute(
            f"SELECT split FROM source_articles WHERE id IN ({','.join('?' * len(ids))})", ids
        )
    }


def test_sft_data_keeps_held_out_and_loo_articles_out(loaded, small_loo, tmp_path):
    provider = llm.FakeProvider()
    loo = evaluation.make_eval_tasks(loaded, provider, source="train-loo")
    briefs = evaluation.make_eval_tasks(loaded, provider, source="train-sft")
    assert loo.done == 4 and briefs.done > 0 and not briefs.failed

    report = sft.export(loaded, tmp_path, dataset_id=briefs.dataset_id, valid_share=0.3)
    assert report["train"] > 0 and report["valid"] > 0
    manifest = json.loads((tmp_path / "manifest.json").read_text())
    used = [e["article_id"] for e in manifest["examples"]]
    # only train articles, and none of the leave-one-out sample the tuned model is judged on
    assert _train_split(loaded, used) == {"train"}
    loo_ids = {
        r[0]
        for r in loaded.execute(
            "SELECT article_id FROM eval_tasks WHERE dataset_id = ?", (loo.dataset_id,)
        )
    }
    assert not loo_ids & set(used)
    assert set(manifest["held_back"]) >= loo_ids

    lines = (tmp_path / "train.jsonl").read_text().splitlines()
    ex = json.loads(lines[0])
    roles = [m["role"] for m in ex["messages"]]
    assert roles == ["system", "user", "assistant"]
    # asked exactly the way `bw baseline` asks, so the tuned model is scored on the same request
    assert ex["messages"][0]["content"] == evaluation.BASELINE_SYSTEM
    assert ex["messages"][1]["content"].startswith("テーマ: ")
    assert manifest["files"]["train"]["examples"] == len(lines)


def test_fine_tuning_briefs_are_never_a_default_or_scored(loaded, small_loo):
    provider = llm.FakeProvider()
    val = evaluation.make_eval_tasks(loaded, provider)
    briefs = evaluation.make_eval_tasks(loaded, provider, source="train-sft")
    assert evaluation.latest_dataset(loaded) == val.dataset_id
    with pytest.raises(ValueError, match="fine-tuning"):
        evaluation.run_baseline(loaded, provider, dataset_id=briefs.dataset_id)


def test_named_condition_is_scored_beside_plain(loaded):
    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(loaded, provider)
    plain = evaluation.run_baseline(loaded, provider)
    local = evaluation.run_baseline(loaded, provider, condition="local_sft")
    assert local.done == plain.done
    assert evaluation.run_baseline(loaded, provider, condition="local_sft").done == 0
    report = evaluation.evaluate(loaded)
    assert {"plain_llm", "local_sft", "human_other"} <= set(report["summary"])
    for bad in ("profile_rag", "Local", "a-b"):
        with pytest.raises(ValueError):
            evaluation.run_baseline(loaded, provider, condition=bad)


def test_to_markdown_keeps_only_own_text():
    segs = [
        {"kind": "paragraph", "text": "はじめに。"},
        {"kind": "heading", "text": "見出し", "level": 3},
        {"kind": "list", "text": "一つ目"},
        {"kind": "list", "text": "二つ目"},
        {"kind": "quote", "text": "他人の文"},
        {"kind": "code", "text": "print(1)"},
        {"kind": "footer", "text": "定型文"},
        {"kind": "paragraph", "text": "おわり。"},
    ]
    assert sft.to_markdown(segs) == "はじめに。\n\n### 見出し\n\n- 一つ目\n- 二つ目\n\nおわり。"


def test_export_sft_cli(loaded, small_loo, tmp_path, monkeypatch):
    provider = llm.FakeProvider()
    evaluation.make_eval_tasks(loaded, provider, source="train-sft")
    db_path = tmp_path / "bw.sqlite"
    loaded.execute("VACUUM INTO ?", (str(db_path),))
    out = tmp_path / "out"
    assert main(["--db", str(db_path), "export-sft", "--out", str(out)]) == 0
    assert (out / "train.jsonl").exists() and (out / "manifest.json").exists()


# -- local provider ----------------------------------------------------------------


class _Server(BaseHTTPRequestHandler):
    reply: dict = {}
    seen: list = []

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        type(self).seen.append((self.path, body))
        data = json.dumps(type(self).reply).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


@pytest.fixture
def server():
    srv = HTTPServer(("127.0.0.1", 0), _Server)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    _Server.seen = []
    yield f"http://127.0.0.1:{srv.server_port}/v1"
    srv.shutdown()


def _req(**kw):
    return llm.LLMRequest(
        purpose="baseline_generate", prompt_version="p", system="S", user="U", **kw
    )


def test_local_provider_talks_openai_chat(server):
    _Server.reply = {
        "choices": [
            {
                "message": {"content": "<think>考え中</think>\n\n# 記事\n本文"},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 10, "completion_tokens": 20},
    }
    p = llm.LocalProvider("my-model", base_url=server, temperature=0.2)
    resp = p.complete(_req(json_schema={"type": "object"}))
    assert resp.text == "# 記事\n本文"
    assert (resp.model, resp.input_tokens, resp.output_tokens) == ("my-model", 10, 20)
    path, body = _Server.seen[0]
    assert path == "/v1/chat/completions"
    assert body["model"] == "my-model" and body["temperature"] == 0.2
    assert [m["role"] for m in body["messages"]] == ["system", "user"]
    assert body["response_format"]["json_schema"]["schema"] == {"type": "object"}
    assert "adapters" not in body

    tuned = llm.LocalProvider("my-model", base_url=server, adapter="/x/lora/run1")
    assert tuned.model == "my-model+run1"
    resp = tuned.complete(_req())
    _, body = _Server.seen[1]
    assert body["model"] == "my-model" and body["adapters"] == "/x/lora/run1"
    assert resp.model == "my-model+run1"


def test_local_provider_errors(server):
    _Server.reply = {"choices": [{"message": {"content": "途中"}, "finish_reason": "length"}]}
    with pytest.raises(llm.LLMError, match="max_tokens"):
        llm.LocalProvider("m", base_url=server).complete(_req())
    with pytest.raises(llm.LLMError, match="cannot reach"):
        llm.LocalProvider("m", base_url="http://127.0.0.1:9/v1").complete(_req())
    with pytest.raises(llm.LLMError, match="--model"):
        llm.make_provider("local", None)
