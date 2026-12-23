"""LLM provider abstraction (ADR 0003).

Providers:
- fake      deterministic, offline. Builds output from `request.metadata`; for tests and CI.
- gemini    Google Gemini via the official SDK (`pip install -e '.[gemini]'`).
- anthropic Claude via the official SDK (`pip install -e '.[anthropic]'`).
- local     a model on this machine behind an OpenAI-compatible server (mlx_lm.server, Ollama,
            llama.cpp); $BW_LOCAL_URL, default http://127.0.0.1:8080/v1 (Phase 8, ADR 0022).
- replay    returns recorded responses from a cassette directory; fails on a miss.
- record    calls a real provider ($BW_RECORD_PROVIDER, default gemini) and writes cassettes.

Every call goes through `call()`, which records model, prompt version, request hash, tokens
and duration in `llm_calls`. `metadata` is never sent to a real model.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from .ids import now, sha256, ulid

DEFAULT_MODELS = {"gemini": "gemini-3.8-flash", "anthropic": "claude-opus-5-5"}
DEFAULT_REAL_PROVIDER = "gemini"
DEFAULT_LOCAL_URL = "http://127.0.0.1:8080/v1"
LOCAL_TIMEOUT_S = 900  # a long article from a small local model can take minutes
DEFAULT_EFFORT = "medium"  # anthropic only


@dataclass
class LLMRequest:
    purpose: str
    prompt_version: str
    system: str
    user: str
    json_schema: dict | None = None
    max_tokens: int = 16000
    metadata: dict = field(default_factory=dict)

    def request_hash(self, model: str) -> str:
        payload = {
            "model": model,
            "prompt_version": self.prompt_version,
            "system": self.system,
            "user": self.user,
            "json_schema": self.json_schema,
        }
        return sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True))


@dataclass
class LLMResponse:
    text: str
    model: str
    input_tokens: int | None = None
    output_tokens: int | None = None
    stop_reason: str | None = None

    def json(self):
        return json.loads(self.text)


class LLMError(RuntimeError):
    pass


class Provider(Protocol):
    name: str
    model: str

    def complete(self, req: LLMRequest) -> LLMResponse: ...


# -- fake --------------------------------------------------------------------


class FakeProvider:
    """Deterministic stand-in. Output depends only on the request, never on randomness."""

    name = "fake"

    def __init__(self, model: str = "fake-model") -> None:
        self.model = model

    def complete(self, req: LLMRequest) -> LLMResponse:
        handler = getattr(self, "_" + req.purpose.replace("-", "_"), None)
        if handler is None:
            raise LLMError(f"fake provider has no handler for purpose {req.purpose!r}")
        text = handler(req)
        return LLMResponse(
            text=text,
            model=self.model,
            input_tokens=len(req.user) // 2,
            output_tokens=len(text) // 2,
            stop_reason="end_turn",
        )

    def _feedback_extract(self, req: LLMRequest) -> str:
        # one inferred item per shortened pair, one item per revision instruction (global unless
        # it says この), one fact item and one with a made-up quote (both to be filtered out)
        m = req.metadata
        items = []
        for p in m.get("pairs", []):
            if p["after"] and len(p["after"]) < len(p["before"]):
                items.append(
                    {
                        "kind": "verbosity",
                        "text": "回りくどい言い方を短くする",
                        "scope": "global",
                        "origin": "inferred",
                        "reason": "短く直している",
                        "evidence": [{"before": p["before"], "after": p["after"]}],
                    }
                )
                break
        for r in m.get("revisions", []):
            items.append(
                {
                    "kind": "other",
                    "text": r["instruction"],
                    "scope": "article" if "この" in r["instruction"] else "global",
                    "origin": "explicit",
                    "reason": "本人の指示",
                    "evidence": [
                        {
                            "before": r["before"],
                            "after": r["after"],
                            "instruction": r["instruction"],
                        }
                    ],
                }
            )
        if m.get("title"):
            t = m["title"]
            items.append(
                {
                    "kind": "title",
                    "text": "タイトルは短くする",
                    "scope": "global",
                    "origin": "inferred",
                    "reason": "短くした",
                    "evidence": [{"before": t["before"], "after": t["after"]}],
                }
            )
        items.append(
            {
                "kind": "fact",
                "text": "回数を正しく書く",
                "scope": "global",
                "origin": "inferred",
                "reason": "",
                "evidence": [{"before": "", "after": ""}],
            }
        )
        items.append(
            {
                "kind": "vocabulary",
                "text": "存在しない根拠",
                "scope": "global",
                "origin": "inferred",
                "reason": "",
                "evidence": [{"before": "どこにもない文", "after": "これもない"}],
            }
        )
        return json.dumps({"items": items}, ensure_ascii=False)

    def _feedback_merge(self, req: LLMRequest) -> str:
        # same text means the same preference; "長く" against "短く" is a conflict
        m = req.metadata
        out = []
        for n, t in enumerate(m.get("new", [])):
            same = next((e["id"] for e in m.get("existing", []) if e["text"] == t), "")
            clash = [
                e["id"]
                for e in m.get("existing", [])
                if e["text"].replace("長く", "短く") == t and t != e["text"]
            ]
            out.append({"n": n, "same_as": same, "conflicts_with": clash})
        return json.dumps({"matches": out}, ensure_ascii=False)

    def _eval_task(self, req: LLMRequest) -> str:
        m = req.metadata
        headings = m.get("headings") or []
        points = [f"{h}について触れる" for h in headings[:5]] or ["体験したことと考えたこと"]
        return json.dumps(
            {
                "theme": f"{m.get('title', '無題')}に関する話題",
                "purpose": "経験と考えを共有する",
                "audience": "ブログの読者",
                "key_points": points,
                "tone_notes": "",
            },
            ensure_ascii=False,
        )

    def _style_traits(self, req: LLMRequest) -> str:
        body = req.metadata.get("body", "")
        h = int(sha256(body)[:8], 16)
        scale = lambda shift: 1 + (h >> shift) % 5  # noqa: E731
        return json.dumps(
            {
                "formality": scale(0),
                "humor": scale(3),
                "tension": scale(6),
                "personal": scale(9),
                "technical": scale(12),
                "structure": "narrative",
                "tone_summary": "淡々とした語り",
                "perspective": "身近な出来事",
                "logic_flow": "出来事から感想へ",
                "evidence": [
                    {"trait": "tone", "quote": body[:20]},
                    {"trait": "x", "quote": "架空"},
                ],
            },
            ensure_ascii=False,
        )

    def _cluster_names(self, req: LLMRequest) -> str:
        clusters = req.metadata.get("clusters", [])
        return json.dumps(
            {
                "clusters": [
                    {
                        "index": c["idx"],
                        "name": f"文体{c['idx']}",
                        "description": "架空の説明。",
                        "traits": [label for label, _ in c["distinctive"][:3]],
                    }
                    for c in clusters
                ]
            },
            ensure_ascii=False,
        )

    def _profile_rules(self, req: LLMRequest) -> str:
        samples = req.metadata.get("samples", {})
        sid, s = next(iter(samples.items()), ("A1", {"body": ""}))
        quote = s["body"].strip()[:15]
        return json.dumps(
            {
                "rules": [
                    {
                        "scope": "structure",
                        "cluster": None,
                        "text": "導入で目的を一文で述べる",
                        "confidence": "medium",
                        "evidence": [{"article": sid, "quote": quote}],
                    },
                    {
                        "scope": "body",
                        "cluster": s.get("cluster"),
                        "text": "架空の規則",
                        "confidence": "low",
                        "evidence": [{"article": sid, "quote": "存在しない引用"}],
                    },
                ],
                "era_changes": ["以前は短い記事が多かった"],
            },
            ensure_ascii=False,
        )

    def _judge(self, req: LLMRequest) -> str:
        labels = req.metadata.get("labels", [])
        cands = [
            {
                "label": lbl,
                **{k: 1 + (i + len(k)) % 5 for k in ("endings", "phrasing", "structure", "tone")},
                "overall": 5 - i % 5,
                "fabricated": ["架空の事実"] if i == 0 else [],
                "reason": "架空の根拠。",
            }
            for i, lbl in enumerate(labels)
        ]
        return json.dumps({"candidates": cands, "ranking": list(labels)}, ensure_ascii=False)

    def _styled_generate(self, req: LLMRequest) -> str:
        text = self._baseline_generate(req)
        if req.metadata.get("profile"):
            text = text.replace("ます。", "る。")
        return text

    def _baseline_generate(self, req: LLMRequest) -> str:
        m = req.metadata
        lines = [f"# {m.get('theme', '記事')}", ""]
        lines.append("今日はこの話題について書いてみます。思ったことを順番にまとめます。")
        for i, point in enumerate(m.get("key_points", []), 1):
            lines += ["", f"## {i}. {point}", "", f"{point}。具体的な経験をもとに整理しました。"]
        lines += ["", "## まとめ", "", "以上です。読んでいただきありがとうございました。"]
        return "\n".join(lines)


# -- anthropic ---------------------------------------------------------------


class AnthropicProvider:
    name = "anthropic"

    def __init__(
        self, model: str = DEFAULT_MODELS["anthropic"], effort: str = DEFAULT_EFFORT
    ) -> None:
        try:
            import anthropic
        except ImportError as exc:  # pragma: no cover - depends on install
            raise LLMError("anthropic SDK is not installed: pip install -e '.[anthropic]'") from exc
        self._anthropic = anthropic
        self.client = anthropic.Anthropic()
        self.model = model
        self.effort = effort

    def complete(self, req: LLMRequest) -> LLMResponse:
        output_config: dict = {"effort": self.effort}
        if req.json_schema is not None:
            output_config["format"] = {"type": "json_schema", "schema": req.json_schema}
        try:
            # Server-side fallback: if the model declines, the API retries on a fallback model.
            response = self.client.beta.messages.create(
                model=self.model,
                max_tokens=req.max_tokens,
                system=req.system,
                messages=[{"role": "user", "content": req.user}],
                output_config=output_config,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
            )
        except self._anthropic.APIStatusError as exc:
            raise LLMError(f"API error {exc.status_code}: {exc.message}") from exc
        except self._anthropic.APIConnectionError as exc:
            raise LLMError(f"connection error: {exc}") from exc
        if response.stop_reason == "refusal":
            category = getattr(response.stop_details, "category", None)
            raise LLMError(f"model declined the request (category={category})")
        if response.stop_reason == "max_tokens":
            raise LLMError("output hit max_tokens; increase max_tokens")
        text = "".join(b.text for b in response.content if b.type == "text")
        return LLMResponse(
            text=text,
            model=response.model,
            input_tokens=response.usage.input_tokens,
            output_tokens=response.usage.output_tokens,
            stop_reason=response.stop_reason,
        )


# -- gemini ------------------------------------------------------------------


class GeminiProvider:
    """Gemini via google-genai. Reads GEMINI_API_KEY (or GOOGLE_API_KEY)."""

    name = "gemini"

    def __init__(self, model: str = DEFAULT_MODELS["gemini"]) -> None:
        try:
            from google import genai
            from google.genai import errors, types
        except ImportError as exc:  # pragma: no cover - depends on install
            raise LLMError("google-genai is not installed: pip install -e '.[gemini]'") from exc
        self._errors, self._types = errors, types
        try:
            self.client = genai.Client()
        except ValueError as exc:  # raised when no API key is configured
            raise LLMError(f"Gemini client: {exc} (set GEMINI_API_KEY)") from exc
        self.model = model

    def complete(self, req: LLMRequest) -> LLMResponse:
        types = self._types
        config = types.GenerateContentConfig(
            system_instruction=req.system,
            max_output_tokens=req.max_tokens,
        )
        if req.json_schema is not None:
            config.response_mime_type = "application/json"
            config.response_json_schema = req.json_schema
        try:
            response = self.client.models.generate_content(
                model=self.model, contents=req.user, config=config
            )
        except self._errors.APIError as exc:
            raise LLMError(f"Gemini API error {exc.code}: {exc.message}") from exc
        feedback = response.prompt_feedback
        if feedback is not None and feedback.block_reason is not None:
            raise LLMError(f"Gemini blocked the prompt ({feedback.block_reason})")
        if not response.candidates:
            raise LLMError("Gemini returned no candidates")
        finish = response.candidates[0].finish_reason
        finish_name = getattr(finish, "name", None) or str(finish)
        if finish_name == "MAX_TOKENS":
            raise LLMError("output hit max_output_tokens; increase max_tokens")
        if finish_name not in ("STOP", "FINISH_REASON_UNSPECIFIED", "None"):
            raise LLMError(f"Gemini stopped early (finish_reason={finish_name})")
        text = response.text or ""
        if not text:
            raise LLMError("Gemini returned an empty response")
        usage = response.usage_metadata
        output_tokens = None
        if usage is not None:
            # thinking tokens are billed as output, so count them
            output_tokens = (usage.candidates_token_count or 0) + (usage.thoughts_token_count or 0)
        return LLMResponse(
            text=text,
            model=response.model_version or self.model,
            input_tokens=usage.prompt_token_count if usage is not None else None,
            output_tokens=output_tokens,
            stop_reason=finish_name.lower(),
        )


# -- local -------------------------------------------------------------------


class LocalProvider:
    """A local model behind an OpenAI-compatible `/chat/completions` (ADR 0022).

    mlx_lm.server, Ollama (`/v1`) and llama.cpp's server all speak it. No SDK and no key:
    the server runs on this machine. The model name is what the server calls it, e.g. a
    Hugging Face id for mlx_lm.server or `qwen3:8b` for Ollama. With a LoRA adapter, start
    the server with it (`mlx_lm.server --adapter-path ...`), or name it per request with
    $BW_LOCAL_ADAPTER (mlx_lm.server's `adapters`). The adapter's folder name joins the model
    name (`model+adapter`), so its calls and cassettes are told apart from the base model's.
    """

    name = "local"

    def __init__(
        self,
        model: str,
        base_url: str | None = None,
        temperature: float | None = None,
        adapter: str | None = None,
    ):
        if not model:
            raise LLMError("the local provider needs --model (the name the server uses)")
        self.served = model
        self.adapter = adapter if adapter is not None else os.environ.get("BW_LOCAL_ADAPTER")
        self.model = f"{model}+{Path(self.adapter).name}" if self.adapter else model
        self.base_url = (base_url or os.environ.get("BW_LOCAL_URL") or DEFAULT_LOCAL_URL).rstrip(
            "/"
        )
        env_t = os.environ.get("BW_TEMPERATURE")
        self.temperature = (
            temperature if temperature is not None else (float(env_t) if env_t else None)
        )

    def complete(self, req: LLMRequest) -> LLMResponse:
        body: dict = {
            "model": self.served,
            "messages": [
                {"role": "system", "content": req.system},
                {"role": "user", "content": req.user},
            ],
            "max_tokens": req.max_tokens,
            "stream": False,
        }
        if self.temperature is not None:
            body["temperature"] = self.temperature
        if self.adapter:
            body["adapters"] = self.adapter
        if req.json_schema is not None:
            body["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": req.purpose, "schema": req.json_schema},
            }
        http = urllib.request.Request(
            self.base_url + "/chat/completions",
            data=json.dumps(body, ensure_ascii=False).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(http, timeout=LOCAL_TIMEOUT_S) as r:
                data = json.loads(r.read())
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode(errors="replace")[:300]
            raise LLMError(f"local server error {exc.code}: {detail}") from exc
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            raise LLMError(f"cannot reach the local server at {self.base_url}: {exc}") from exc
        except json.JSONDecodeError as exc:
            raise LLMError("local server did not answer with JSON") from exc
        choices = data.get("choices") or []
        if not choices:
            raise LLMError("local server returned no choices")
        finish = choices[0].get("finish_reason")
        if finish == "length":
            raise LLMError("output hit max_tokens; increase max_tokens")
        text = (choices[0].get("message") or {}).get("content") or ""
        text = _strip_think(text)
        if not text:
            raise LLMError("local server returned an empty response")
        usage = data.get("usage") or {}
        return LLMResponse(
            text=text,
            model=self.model,  # what we asked for (+adapter): servers report paths or tags
            input_tokens=usage.get("prompt_tokens"),
            output_tokens=usage.get("completion_tokens"),
            stop_reason=finish or "stop",
        )


def _strip_think(text: str) -> str:
    """Drop a leading <think>...</think> block that reasoning models put before the answer."""
    s = text.lstrip()
    if s.startswith("<think>"):
        end = s.find("</think>")
        s = s[end + len("</think>") :] if end >= 0 else ""
    return s.strip()


# -- replay / record ---------------------------------------------------------


class ReplayProvider:
    name = "replay"

    def __init__(self, cassette_dir: str | Path, model: str) -> None:
        self.dir = Path(cassette_dir)
        self.model = model

    def path(self, req: LLMRequest) -> Path:
        return self.dir / f"{req.request_hash(self.model)}.json"

    def complete(self, req: LLMRequest) -> LLMResponse:
        p = self.path(req)
        if not p.exists():
            raise LLMError(f"no cassette for {req.purpose} ({p.name}); record it first")
        return LLMResponse(**json.loads(p.read_text(encoding="utf-8")))


class RecordingProvider:
    name = "record"

    def __init__(self, inner: Provider, cassette_dir: str | Path) -> None:
        self.inner = inner
        self.model = inner.model
        self.replay = ReplayProvider(cassette_dir, inner.model)

    def complete(self, req: LLMRequest) -> LLMResponse:
        resp = self.inner.complete(req)
        p = self.replay.path(req)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(resp.__dict__, ensure_ascii=False, indent=1), encoding="utf-8")
        return resp


def make_provider(
    name: str | None = None, model: str | None = None, cassette_dir: str | Path | None = None
) -> Provider:
    name = name or os.environ.get("BW_PROVIDER", "fake")
    model = model or os.environ.get("BW_MODEL")
    effort = os.environ.get("BW_EFFORT", DEFAULT_EFFORT)
    cassette_dir = cassette_dir or os.environ.get("BW_CASSETTES", "datasets/cassettes")
    real = os.environ.get("BW_RECORD_PROVIDER", DEFAULT_REAL_PROVIDER)

    def make_real(kind: str) -> Provider:
        if kind == "gemini":
            return GeminiProvider(model or DEFAULT_MODELS["gemini"])
        if kind == "anthropic":
            return AnthropicProvider(model or DEFAULT_MODELS["anthropic"], effort)
        if kind == "local":
            return LocalProvider(model or "")
        raise ValueError(f"unknown real provider {kind!r} (gemini | anthropic | local)")

    if name == "fake":
        return FakeProvider(model or "fake-model")
    if name in ("gemini", "anthropic", "local"):
        return make_real(name)
    if name == "replay":
        # the cassette key includes the model, so replay with the model that recorded
        return ReplayProvider(cassette_dir, model or DEFAULT_MODELS.get(real, real))
    if name == "record":
        return RecordingProvider(make_real(real), cassette_dir)
    raise ValueError(
        f"unknown provider {name!r} (fake | gemini | anthropic | local | replay | record)"
    )


def call(conn: sqlite3.Connection, provider: Provider, req: LLMRequest) -> tuple[str, LLMResponse]:
    """Run a request and log it. Returns (llm_call_id, response)."""
    started = time.monotonic()
    resp = provider.complete(req)
    call_id = ulid("llm")
    with conn:
        conn.execute(
            "INSERT INTO llm_calls (id, purpose, provider, model, prompt_version, request_hash,"
            " input_tokens, output_tokens, duration_ms, stop_reason, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                call_id,
                req.purpose,
                provider.name,
                resp.model,
                req.prompt_version,
                req.request_hash(provider.model),
                resp.input_tokens,
                resp.output_tokens,
                int((time.monotonic() - started) * 1000),
                resp.stop_reason,
                now(),
            ),
        )
    return call_id, resp
