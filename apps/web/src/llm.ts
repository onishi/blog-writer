// LLM calls from the writing service (ROADMAP 5-D, ADR 0012), the Worker side of ADR 0003.
//
// gemini  Google Gemini over its REST API (generateContent). The key is the GEMINI_API_KEY
//         secret (`wrangler secret put`), never a var in wrangler.jsonc.
// fake    deterministic and offline: builds an answer from the request. For tests and for
//         trying the service locally without a key. Never the default.

import type { Env } from "./env.ts";

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models";

export interface LLMRequest {
  kind: "plan" | "outline" | "body" | "revise" | "title" | "consistency";
  system: string;
  user: string;
  schema: object | null; // JSON Schema of the answer; null for Markdown
  maxTokens?: number;
  /** Read by the fake provider only; never sent to a model. */
  hints?: Record<string, unknown>;
}

export interface LLMResponse {
  text: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
}

export class LLMError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503 = 502,
  ) {
    super(message);
  }
}

export interface Provider {
  name: string;
  model: string;
  complete(req: LLMRequest): Promise<LLMResponse>;
}

// Gemini sometimes answers 429 / 5xx when it is busy: try again after a short wait, a few times.
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
export const RETRY_WAITS_MS = [1500, 4000];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function provider(env: Env, fetcher: typeof fetch = fetch, sleep: (ms: number) => Promise<unknown> = wait): Provider {
  const name = env.LLM_PROVIDER || "gemini";
  if (name === "fake") return fake;
  if (name !== "gemini") throw new LLMError(`unknown LLM_PROVIDER ${name}`, 503);
  if (!env.GEMINI_API_KEY) throw new LLMError("no GEMINI_API_KEY secret is set", 503);
  return gemini(env.GEMINI_API_KEY, env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL, fetcher, sleep);
}

// -- gemini --------------------------------------------------------------------------------

interface GeminiAnswer {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  modelVersion?: string;
  error?: { code?: number; message?: string };
}

function gemini(key: string, model: string, fetcher: typeof fetch, sleep: (ms: number) => Promise<unknown>): Provider {
  return {
    name: "gemini",
    model,
    async complete(req) {
      const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxTokens ?? 16000 };
      if (req.schema) {
        generationConfig.responseMimeType = "application/json";
        generationConfig.responseJsonSchema = req.schema;
      }
      const call = () =>
        fetcher(`${GEMINI_URL}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: req.system }] },
            contents: [{ role: "user", parts: [{ text: req.user }] }],
            generationConfig,
          }),
        });
      let res: Response | null = null;
      let body: GeminiAnswer = {};
      let failure = "";
      for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt++) {
        if (attempt) await sleep(RETRY_WAITS_MS[attempt - 1]);
        try {
          res = await call();
        } catch (e) {
          res = null;
          failure = `network error: ${(e as Error).message}`;
          continue;
        }
        body = (await res.json().catch(() => ({}))) as GeminiAnswer;
        if (res.ok || !RETRY_STATUS.has(res.status)) break;
        failure = `${res.status}: ${body.error?.message ?? "no details"}`;
      }
      const tries = RETRY_WAITS_MS.length + 1;
      if (!res || (!res.ok && RETRY_STATUS.has(res.status))) {
        throw new LLMError(`Gemini が混み合っていて応答しませんでした（${tries} 回試しました）。少し待ってから、もう一度押してください。（Gemini API ${failure}）`, 503);
      }
      if (!res.ok) throw new LLMError(`Gemini API error ${res.status}: ${body.error?.message ?? "no details"}`);
      if (body.promptFeedback?.blockReason) throw new LLMError(`Gemini blocked the prompt (${body.promptFeedback.blockReason})`);
      const cand = body.candidates?.[0];
      if (!cand) throw new LLMError("Gemini returned no candidates");
      const finish = cand.finishReason ?? "STOP";
      if (finish === "MAX_TOKENS") throw new LLMError("output hit maxOutputTokens");
      if (finish !== "STOP" && finish !== "FINISH_REASON_UNSPECIFIED") throw new LLMError(`Gemini stopped early (${finish})`);
      const text = (cand.content?.parts ?? [])
        .filter((p) => !p.thought)
        .map((p) => p.text ?? "")
        .join("");
      if (!text) throw new LLMError("Gemini returned an empty response");
      const u = body.usageMetadata;
      return {
        text,
        model: body.modelVersion || model,
        inputTokens: u?.promptTokenCount ?? null,
        // thinking tokens are billed as output, so count them (as llm.py does)
        outputTokens: u ? (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) : null,
        stopReason: finish.toLowerCase(),
      };
    },
  };
}

// -- fake ----------------------------------------------------------------------------------

const fake: Provider = {
  name: "fake",
  model: "fake-1",
  async complete(req) {
    const h = (req.hints ?? {}) as {
      theme?: string;
      keyPoints?: string[];
      targetLength?: number;
      candidates?: number;
      round?: number;
      plan?: { title: string };
      outline?: { sections: { heading: string; points: string[] }[] };
    };
    const theme = h.theme ?? "テーマ";
    let text: string;
    if (req.kind === "plan") {
      const n = h.candidates ?? 3;
      const r = h.round ?? 1;
      text = JSON.stringify({
        candidates: Array.from({ length: n }, (_, i) => ({
          title: `${theme}（案${r}-${i + 1}）`,
          angle: `${theme}を切り口${i + 1}から書く`,
          claim: `${theme}について言いたいこと${i + 1}`,
        })),
      });
    } else if (req.kind === "outline") {
      const points = h.keyPoints?.length ? h.keyPoints : [theme];
      const total = h.targetLength ?? 1500;
      const sections = [
        { heading: "", role: "導入", points: [`${h.plan?.title ?? theme}の書き出し`], length: Math.round(total * 0.2) },
        ...points.map((p, i) => ({ heading: `その${i + 1}`, role: "本題", points: [p], length: Math.round((total * 0.6) / points.length) })),
        { heading: "まとめ", role: "締め", points: ["振り返り"], length: Math.round(total * 0.2) },
      ];
      text = JSON.stringify({ sections });
    } else if (req.kind === "consistency") {
      // one issue on the first block outside the changed range, if there is one
      const r = req.hints as { blocks: number; start: number; end: number };
      const b = r.start > 0 ? 0 : r.end < r.blocks ? r.end : -1;
      text = JSON.stringify({ issues: b < 0 ? [] : [{ block: b, kind: "duplicate", problem: "直した段落と同じことを書いている", suggestion: "重なる部分を削る" }, { block: r.start, kind: "gap", problem: "範囲内", suggestion: "x" }] });
    } else if (req.kind === "title") {
      const r = req.hints as { theme?: string; instruction?: string };
      text = JSON.stringify({ titles: [1, 2, 3].map((i) => `${r.theme ?? "記事"}のタイトル案${i}${r.instruction ? `（${r.instruction}）` : ""}`) });
    } else if (req.kind === "revise") {
      const r = req.hints as { target?: string; instruction?: string };
      text = `${r.target ?? ""}（${r.instruction ?? ""}のとおり直した）`;
    } else {
      const secs = h.outline?.sections ?? [];
      text = secs.map((s) => (s.heading ? `## ${s.heading}\n\n` : "") + s.points.map((p) => `${p}について書く。`).join("\n")).join("\n\n");
    }
    return { text, model: "fake-1", inputTokens: [...req.system, ...req.user].length, outputTokens: [...text].length, stopReason: "stop" };
  },
};
