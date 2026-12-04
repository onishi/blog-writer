"""GeminiProvider against a stub client: checks request shape and response handling offline."""

from types import SimpleNamespace

import pytest

from bw import llm

genai_types = pytest.importorskip("google.genai.types")
genai_errors = pytest.importorskip("google.genai.errors")


def make_response(text="ok", finish="STOP", block=None):
    return SimpleNamespace(
        text=text,
        candidates=[SimpleNamespace(finish_reason=genai_types.FinishReason[finish])],
        prompt_feedback=SimpleNamespace(block_reason=block) if block else None,
        usage_metadata=SimpleNamespace(
            prompt_token_count=10, candidates_token_count=5, thoughts_token_count=3
        ),
        model_version="gemini-test-001",
    )


class StubModels:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def generate_content(self, **kwargs):
        self.calls.append(kwargs)
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


def provider(response):
    p = llm.GeminiProvider.__new__(llm.GeminiProvider)
    p._errors, p._types, p.model = genai_errors, genai_types, "gemini-test"
    p.client = SimpleNamespace(models=StubModels(response))
    return p


REQ = llm.LLMRequest(purpose="eval_task", prompt_version="v", system="sys", user="u")


def test_structured_request_and_usage():
    p = provider(make_response('{"a": 1}'))
    req = llm.LLMRequest(
        purpose="eval_task",
        prompt_version="v",
        system="sys",
        user="u",
        json_schema={"type": "object"},
        max_tokens=123,
    )
    resp = p.complete(req)
    call = p.client.models.calls[0]
    assert call["model"] == "gemini-test" and call["contents"] == "u"
    assert call["config"].system_instruction == "sys"
    assert call["config"].max_output_tokens == 123
    assert call["config"].response_mime_type == "application/json"
    assert call["config"].response_json_schema == {"type": "object"}
    assert resp.json() == {"a": 1}
    assert (resp.input_tokens, resp.output_tokens) == (10, 8)
    assert resp.model == "gemini-test-001" and resp.stop_reason == "stop"


def test_plain_text_request_has_no_json_config():
    p = provider(make_response("本文"))
    p.complete(REQ)
    assert p.client.models.calls[0]["config"].response_mime_type is None


@pytest.mark.parametrize(
    "response, message",
    [
        (make_response(finish="MAX_TOKENS"), "max_output_tokens"),
        (make_response(finish="SAFETY"), "SAFETY"),
        (make_response(block="SAFETY"), "blocked"),
        (make_response(text=""), "empty"),
    ],
)
def test_failures_raise_llm_error(response, message):
    with pytest.raises(llm.LLMError, match=message):
        provider(response).complete(REQ)


def test_api_error_becomes_llm_error():
    err = genai_errors.APIError(429, {"error": {"message": "quota", "status": "x"}})
    with pytest.raises(llm.LLMError, match="429"):
        provider(err).complete(REQ)


def test_factory_defaults(monkeypatch):
    monkeypatch.delenv("BW_RECORD_PROVIDER", raising=False)
    replay = llm.make_provider("replay", cassette_dir="x")
    assert replay.model == llm.DEFAULT_MODELS["gemini"]
    with pytest.raises(ValueError):
        llm.make_provider("nope")
