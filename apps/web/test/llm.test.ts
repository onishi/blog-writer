import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.ts";
import { LLMError, provider } from "../src/llm.ts";

const env = { LLM_PROVIDER: "gemini", GEMINI_API_KEY: "test-key" } as unknown as Env;
const ok = { candidates: [{ content: { parts: [{ text: "答え" }] }, finishReason: "STOP" }] };
const req = { kind: "plan" as const, system: "s", user: "u", schema: null };

function scripted(answers: (number | "throw")[]) {
  const calls: number[] = [];
  const fetcher = (async () => {
    const a = answers[calls.length];
    calls.push(calls.length);
    if (a === "throw") throw new Error("connection reset");
    return new Response(JSON.stringify(a === 200 ? ok : { error: { message: "busy" } }), { status: a });
  }) as unknown as typeof fetch;
  const waits: number[] = [];
  return { p: provider(env, fetcher, async (ms) => waits.push(ms)), calls, waits };
}

describe("gemini retries", () => {
  it("tries again when Gemini is busy, then answers", async () => {
    const s = scripted([503, "throw", 200]);
    expect((await s.p.complete(req)).text).toBe("答え");
    expect(s.calls.length).toBe(3);
    expect(s.waits).toEqual([1500, 4000]);
  });

  it("gives up after three tries with a message saying to try later", async () => {
    const s = scripted([503, 429, 503]);
    const e = await s.p.complete(req).catch((x) => x);
    expect(e).toBeInstanceOf(LLMError);
    expect(e.status).toBe(503);
    expect(e.message).toContain("混み合って");
    expect(e.message).toContain("503: busy");
  });

  it("does not retry an error that will not go away", async () => {
    const s = scripted([400]);
    const e = await s.p.complete(req).catch((x) => x);
    expect(e.message).toContain("Gemini API error 400");
    expect(s.calls.length).toBe(1);
  });
});
