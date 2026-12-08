import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index.ts";
import * as drafts from "../src/drafts.ts";
import { provider } from "../src/llm.ts";

const [A, B] = env.FIXTURE_ARTIFACTS;
const BASE = "http://localhost/api";

const call = (path: string, init?: RequestInit, e: object = env) => app.request(`${BASE}${path}`, init, e);
const json = async (path: string, init?: RequestInit, e?: object) => {
  const res = await call(path, init, e);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, data: unknown = {}, e?: object) => json(path, { method: "POST", body: JSON.stringify(data) }, e);
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

async function deploy(a: { id: string; files: Record<string, string> }) {
  for (const [path, b64] of Object.entries(a.files)) {
    await call(`/artifacts/${a.id}/files/${path}`, { method: "PUT", body: bytes(b64) });
  }
  expect((await post(`/artifacts/${a.id}/register`)).status).toBe(200);
}

const brief = { theme: "週末の散歩", key_points: ["近所の公園を歩いた", "桜が咲いていた"], target_length: 1200 };

beforeEach(async () => {
  await env.DB.batch(
    ["draft_events", "generations", "draft_versions", "drafts", "artifact_events", "artifacts"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  for (const o of (await env.ARTIFACTS.list()).objects) await env.ARTIFACTS.delete(o.key);
  await deploy(A);
  await deploy(B);
  await post(`/artifacts/${A.id}/activate`);
});

const versionsOf = (d: any, kind: string) => d.versions.filter((v: any) => v.kind === kind);

describe("drafts", () => {
  it("goes plan -> outline -> body, each only after the one before is approved", async () => {
    const created = await post("/drafts", brief);
    expect(created.status).toBe(201);
    const d = created.body;
    expect(d.stage).toBe("plan");
    expect(d.artifact_id).toBe(A.id);
    expect(d.research.references.length).toBeGreaterThan(0);

    // nothing downstream before approval
    expect((await post(`/drafts/${d.id}/outline/generate`)).status).toBe(409);
    expect((await post(`/drafts/${d.id}/body/generate`)).status).toBe(409);

    const plans = await post(`/drafts/${d.id}/plan/generate`);
    expect(plans.status).toBe(201);
    expect(plans.body.version_ids).toHaveLength(3);
    const planId = plans.body.version_ids[1];
    expect((await post(`/drafts/${d.id}/versions/${planId}/approve`)).body.stage).toBe("outline");
    expect((await post(`/drafts/${d.id}/body/generate`)).status).toBe(409);

    const outline = await post(`/drafts/${d.id}/outline/generate`);
    expect(outline.status).toBe(201);
    const o = outline.body.draft.versions.find((v: any) => v.id === outline.body.version_ids[0]);
    expect(o.based_on).toBe(planId);
    expect(o.content.sections.map((s: any) => s.role)).toEqual(["導入", "本題", "本題", "締め"]);
    expect((await post(`/drafts/${d.id}/versions/${o.id}/approve`)).body.stage).toBe("body");

    const body = await post(`/drafts/${d.id}/body/generate`);
    expect(body.status).toBe(201);
    const b = body.body.draft.versions.find((v: any) => v.id === body.body.version_ids[0]);
    expect(b.content.markdown).toContain("## その1");
    const done = await post(`/drafts/${d.id}/versions/${b.id}/approve`);
    expect(done.body.stage).toBe("proofread");

    // every call recorded with the artifact, prompt version and references
    const gens = done.body.generations;
    expect(gens.map((g: any) => g.kind)).toEqual(["plan", "outline", "body"]);
    expect(gens.map((g: any) => g.prompt_version)).toEqual(["plan-1+render-3", "outline-1+render-3", "body-1+render-3"]);
    expect(gens.every((g: any) => g.artifact_id === A.id && g.refs.length > 0 && g.input_hash.length === 64)).toBe(true);
  });

  it("keeps the draft's artifact when the active one changes", async () => {
    const d = (await post("/drafts", brief)).body;
    await post(`/artifacts/${B.id}/activate`);
    const plans = await post(`/drafts/${d.id}/plan/generate`);
    expect(plans.body.draft.generations[0].artifact_id).toBe(A.id);
    const fresh = (await post("/drafts", brief)).body;
    expect(fresh.artifact_id).toBe(B.id);
    // A is retired, not gone: the old draft still generates with it
    expect((await post(`/drafts/${d.id}/plan/generate`)).body.draft.generations[1].artifact_id).toBe(A.id);
  });

  it("marks what an upstream change left behind as stale, without overwriting it", async () => {
    const d = (await post("/drafts", brief)).body;
    const [p1, p2] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p1}/approve`);
    const o1 = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids[0];
    await post(`/drafts/${d.id}/versions/${o1}/approve`);

    // approving another plan makes the outline stale; it stays, approved but unusable
    let v = (await post(`/drafts/${d.id}/versions/${p2}/approve`)).body;
    expect(v.stage).toBe("outline");
    const outline = v.versions.find((x: any) => x.id === o1);
    expect(outline.approved).toBe(true);
    expect(outline.stale).toBe("upstream");
    expect((await post(`/drafts/${d.id}/body/generate`)).status).toBe(409);
    expect((await post(`/drafts/${d.id}/versions/${o1}/approve`)).status).toBe(409);

    // changing the brief makes everything stale, plans included
    const res = await json(`/drafts/${d.id}/brief`, { method: "PUT", body: JSON.stringify({ ...brief, key_points: ["川沿いを歩いた"] }) });
    expect(res.body.brief_rev).toBe(2);
    expect(res.body.stage).toBe("plan");
    expect(versionsOf(res.body, "plan").every((x: any) => x.stale)).toBe(true);
    expect((await post(`/drafts/${d.id}/versions/${p1}/approve`)).status).toBe(409);
    expect((await post(`/drafts/${d.id}/outline/generate`)).status).toBe(409);
    // nothing was deleted
    expect(res.body.versions).toHaveLength(4);

    // an edit makes a current version from an old one
    const e = await post(`/drafts/${d.id}/versions/${p1}/edit`, { content: { title: "川沿いの散歩", angle: "川", claim: "歩くとよい" } });
    expect(e.status).toBe(201);
    v = (await post(`/drafts/${d.id}/versions/${e.body.version_id}/approve`)).body;
    expect(v.stage).toBe("outline");
    expect(v.versions.find((x: any) => x.id === e.body.version_id).parent_id).toBe(p1);
  });

  it("rejects plans, and asks for different ones next time", async () => {
    const d = (await post("/drafts", brief)).body;
    const ids = (await post(`/drafts/${d.id}/plan/generate`, { candidates: 2 })).body.version_ids;
    expect(ids).toHaveLength(2);
    const r = await post(`/drafts/${d.id}/versions/${ids[0]}/reject`, { note: "硬い" });
    expect(r.body.versions.find((x: any) => x.id === ids[0]).status).toBe("rejected");
    expect((await post(`/drafts/${d.id}/versions/${ids[0]}/approve`)).status).toBe(409);
    await post(`/drafts/${d.id}/versions/${ids[1]}/approve`);
    expect((await post(`/drafts/${d.id}/versions/${ids[1]}/reject`)).status).toBe(409);
    const again = await post(`/drafts/${d.id}/plan/generate`, { note: "もっとくだけた感じで" });
    expect(again.body.draft.versions.filter((x: any) => x.kind === "plan")).toHaveLength(5);
  });

  it("checks edits and briefs", async () => {
    expect((await post("/drafts", { theme: " " })).status).toBe(400);
    expect((await post("/drafts", { ...brief, target_length: 10 })).status).toBe(400);
    expect((await post("/drafts", { ...brief, options: { pinned: [["art_nope", ["vocabulary"]]] } })).status).toBe(400);
    expect((await post("/drafts", { ...brief, options: { mode: 99 } })).status).toBe(400);
    const d = (await post("/drafts", brief)).body;
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    expect((await post(`/drafts/${d.id}/versions/${p}/edit`, { content: { title: "" } })).status).toBe(400);
    expect((await post(`/drafts/${d.id}/versions/dv_nope/approve`)).status).toBe(404);
  });

  it("records a failed call and keeps the draft as it was", async () => {
    const d = (await post("/drafts", brief)).body;
    const garbage = { name: "stub", model: "stub-1", complete: async () => ({ text: "not json", model: "stub-1", inputTokens: 1, outputTokens: 1, stopReason: "stop" }) };
    await expect(drafts.generate(env, garbage, d.id, "plan", {}, "me")).rejects.toThrow("not JSON");
    const g = (await json(`/drafts/${d.id}`)).body;
    expect(g.versions).toHaveLength(0);
    expect(g.generations).toHaveLength(1);
    expect(g.generations[0].error).toContain("not JSON");

    const res = await post(`/drafts/${d.id}/plan/generate`, {}, { ...env, LLM_PROVIDER: "gemini", GEMINI_API_KEY: "" });
    expect(res.status).toBe(503);
    expect(res.body.error).toContain("GEMINI_API_KEY");
    const v = (await json(`/drafts/${d.id}`)).body;
    expect(v.versions).toHaveLength(0);
  });

  it("deletes a draft with everything made for it", async () => {
    const d = (await post("/drafts", brief)).body;
    await post(`/drafts/${d.id}/plan/generate`);
    expect((await json(`/drafts/${d.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await json(`/drafts/${d.id}`)).status).toBe(404);
    const left = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM generations) + (SELECT COUNT(*) FROM draft_versions) AS n").first<{ n: number }>();
    expect(left!.n).toBe(0);
  });
});

describe("article library", () => {
  it("lists, searches and shows articles of the active artifact (or the one named)", async () => {
    const all = await json("/articles");
    expect(all.status).toBe(200);
    expect(all.body.artifact_id).toBe(A.id);
    expect(all.body.articles.length).toBe(Math.min(30, all.body.total));
    const dates = all.body.articles.map((a: any) => a.published_at ?? "");
    expect([...dates].sort().reverse()).toEqual(dates);
    const first = all.body.articles[0];
    const hit = await json(`/articles?q=${encodeURIComponent(first.title)}&limit=5`);
    expect(hit.body.articles[0].id).toBe(first.id);
    expect(hit.body.articles[0].score).toBeGreaterThan(0);
    const one = await json(`/articles/${first.id}`);
    expect([...one.body.text].length).toBe(first.chars);
    expect((await json("/articles/art_nope")).status).toBe(404);
    expect((await json(`/articles?artifact_id=${B.id}`)).body.artifact_id).toBe(B.id);
    const prof = await json("/profile");
    expect(prof.body.clusters.length).toBeGreaterThan(0);
  });

  it("lists drafts with their stage", async () => {
    const d = (await post("/drafts", brief)).body;
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const l = (await json("/drafts")).body.drafts;
    expect(l).toEqual([expect.objectContaining({ id: d.id, theme: "週末の散歩", stage: "outline" })]);
  });
});

describe("gemini provider", () => {
  it("sends the system prompt, the schema and the key header, and reads the answer", async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const stub = (async (url: string, init: RequestInit) => {
      sent = { url, init };
      return Response.json({
        candidates: [{ content: { parts: [{ text: "考え中", thought: true }, { text: '{"candidates":[]}' }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 4 },
        modelVersion: "gemini-x",
      });
    }) as unknown as typeof fetch;
    const p = provider({ ...env, LLM_PROVIDER: "gemini", GEMINI_API_KEY: "test-key", GEMINI_MODEL: "gemini-x" }, stub);
    const res = await p.complete({ kind: "plan", system: "SYS", user: "USER", schema: { type: "object" } });
    expect(res).toEqual({ text: '{"candidates":[]}', model: "gemini-x", inputTokens: 10, outputTokens: 7, stopReason: "stop" });
    expect(sent!.url).toContain("/models/gemini-x:generateContent");
    expect((sent!.init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    const req = JSON.parse(sent!.init.body as string);
    expect(req.systemInstruction.parts[0].text).toBe("SYS");
    expect(req.generationConfig.responseJsonSchema).toEqual({ type: "object" });
    expect(JSON.stringify(req)).not.toContain("hints");
  });

  it("turns truncated and failed answers into errors", async () => {
    const answer = (body: object, status = 200) =>
      provider({ ...env, LLM_PROVIDER: "gemini", GEMINI_API_KEY: "k" }, (async () => Response.json(body, { status })) as unknown as typeof fetch);
    await expect(answer({ candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "MAX_TOKENS" }] }).complete({ kind: "body", system: "", user: "", schema: null })).rejects.toThrow("maxOutputTokens");
    await expect(answer({ error: { message: "bad key" } }, 403).complete({ kind: "body", system: "", user: "", schema: null })).rejects.toThrow("403: bad key");
    await expect(answer({ promptFeedback: { blockReason: "SAFETY" } }).complete({ kind: "body", system: "", user: "", schema: null })).rejects.toThrow("blocked");
  });
});
