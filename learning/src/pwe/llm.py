"""LLM provider abstraction (ADR 0003).

Providers:
- fake      deterministic, offline. Builds output from `request.metadata`; for tests and CI.
- anthropic Claude via the official SDK (`pip install -e '.[anthropic]'`).
- replay    returns recorded responses from a cassette directory; fails on a miss.
- record    calls an inner provider (anthropic) and writes cassettes.

Every call goes through `call()`, which records model, prompt version, request hash, tokens
and duration in `llm_calls`. `metadata` is never sent to a real model.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from .ids import now, sha256, ulid

DEFAULT_MODEL = "claude-opus-5-5"
DEFAULT_EFFORT = "medium"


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

    def __init__(self, model: str = DEFAULT_MODEL, effort: str = DEFAULT_EFFORT) -> None:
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


# -- replay / record ---------------------------------------------------------


class ReplayProvider:
    name = "replay"

    def __init__(self, cassette_dir: str | Path, model: str = DEFAULT_MODEL) -> None:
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
    name = name or os.environ.get("PWE_PROVIDER", "fake")
    model = model or os.environ.get("PWE_MODEL")
    effort = os.environ.get("PWE_EFFORT", DEFAULT_EFFORT)
    cassette_dir = cassette_dir or os.environ.get("PWE_CASSETTES", "datasets/cassettes")
    if name == "fake":
        return FakeProvider(model or "fake-model")
    if name == "anthropic":
        return AnthropicProvider(model or DEFAULT_MODEL, effort)
    if name == "replay":
        return ReplayProvider(cassette_dir, model or DEFAULT_MODEL)
    if name == "record":
        return RecordingProvider(AnthropicProvider(model or DEFAULT_MODEL, effort), cassette_dir)
    raise ValueError(f"unknown provider {name!r} (fake | anthropic | replay | record)")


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
