import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index.ts";
import * as drafts from "../src/drafts.ts";
import * as sync from "../src/sync.ts";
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
    expect(gens.map((g: any) => g.prompt_version)).toEqual(["plan-1+render-3", "outline-1+render-3", "body-3+links-1+render-3"]);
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

describe("reference scope", () => {
  const put = (path: string, data: unknown) => json(path, { method: "PUT", body: JSON.stringify(data) });
  const yearOf = (r: any) => Number((r.published_at ?? "0").slice(0, 4));

  it("chooses references from the years asked for, keeping pinned articles", async () => {
    const all = (await post("/drafts", brief)).body.research.references;
    const years = all.map(yearOf).filter((y: number) => y > 0);
    const from = Math.max(...years);
    const d = (await post("/drafts", { ...brief, options: { years: [from, from] } })).body;
    expect(d.research.references.length).toBeGreaterThan(0);
    expect(d.research.references.every((r: any) => yearOf(r) === from)).toBe(true);

    // a pinned article from another year stays
    const old = (await json(`/articles?limit=200`)).body.articles.find((a: any) => yearOf(a) < from);
    const pinned = (await post("/drafts", { ...brief, options: { years: [from, from], pinned: [[old.id, ["mood"]]] } })).body;
    expect(pinned.research.references[0]).toMatchObject({ id: old.id, role: "pinned", aspects: ["mood"] });

    // changing the years is a brief change: what was made before goes stale
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    const changed = await put(`/drafts/${d.id}/brief`, { ...brief, options: { years: [from - 1, from] } });
    expect(changed.status).toBe(200);
    expect(changed.body.versions.find((v: any) => v.id === p).stale).toBe("brief");

    for (const years of [[2020, 2019], [2020], ["2020", "2021"], [1800, 2020]]) {
      expect((await post("/drafts", { ...brief, options: { years } })).status).toBe(400);
    }
  });

  it("puts the articles attached to sections into the body prompt", async () => {
    const d = (await post("/drafts", brief)).body;
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const [o] = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids;
    const view = (await json(`/drafts/${d.id}`)).body;
    const sections = view.versions.find((v: any) => v.id === o).content.sections;
    expect(sections.every((s: any) => s.refs === undefined)).toBe(true);

    const arts = (await json(`/articles?limit=200`)).body.articles;
    const used = new Set(d.research.references.map((r: any) => r.id));
    const [x, y] = arts.filter((a: any) => !used.has(a.id));
    sections[1].refs = [[x.id, ["structure"]]];
    sections[2].refs = [[x.id, ["logic"]], [y.id, []]];
    const edited = await post(`/drafts/${d.id}/versions/${o}/edit`, { content: { sections } });
    expect(edited.status).toBe(201);
    const saved = edited.body.draft.versions.find((v: any) => v.id === edited.body.version_id);
    expect(saved.content.sections[2].refs).toEqual([[x.id, ["logic"]], [y.id, []]]);
    await post(`/drafts/${d.id}/versions/${edited.body.version_id}/approve`);

    let seen: any;
    const fake = provider({ ...env, LLM_PROVIDER: "fake" } as any);
    const capture = { ...fake, complete: (req: any) => ((seen = req), fake.complete(req)) };
    const r = await drafts.generate(env as any, capture, d.id, "body", {}, null);
    const refs = r.draft.generations.at(-1)!.refs;
    const rx = refs.findIndex((g: any) => g.id === x.id);
    const ry = refs.findIndex((g: any) => g.id === y.id);
    expect(refs[rx]).toMatchObject({ role: "pinned", aspects: ["structure", "logic"] });
    expect(refs[ry]).toMatchObject({ role: "pinned", aspects: [] });
    expect(seen.user).toContain(`参考: R${rx + 1}（構成・見出しの立て方）`);
    expect(seen.user).toContain(`参考: R${rx + 1}（論理展開・話の運び）、R${ry + 1}`);
    expect(seen.system).toContain("参考記事の内容や事実は持ち込まない");

    // checked: known articles and aspects, a few per section and in all
    const bad = async (refs: unknown, at = 0) => {
      const s = structuredClone(sections);
      s[at].refs = refs;
      return (await post(`/drafts/${d.id}/versions/${o}/edit`, { content: { sections: s } })).status;
    };
    expect(await bad([["art_nope", []]])).toBe(400);
    expect(await bad([[x.id, ["tone"]]])).toBe(400);
    expect(await bad([[x.id, []], [x.id, []]])).toBe(400);
    expect(await bad(arts.slice(0, 3).map((a: any) => [a.id, []]))).toBe(400);
    const many = structuredClone(sections); // 2 per section, but more than 4 in all
    many.forEach((s: any, i: number) => (s.refs = [[arts[2 * i].id, []], [arts[2 * i + 1].id, []]]));
    expect((await post(`/drafts/${d.id}/versions/${o}/edit`, { content: { sections: many } })).status).toBe(400);
  });
});

describe("partial revision", () => {
  async function withBody() {
    const d = (await post("/drafts", brief)).body;
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const [o] = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${o}/approve`);
    const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
    const md = "書き出しの段落。\n\n## その1\n\n公園の段落。\n\n## その2\n\n桜の段落。\n長めに続く。\n\n## まとめ\n\n締めの段落。\n";
    const e = await post(`/drafts/${d.id}/versions/${b}/edit`, { content: { markdown: md } });
    return { id: d.id, vid: e.body.version_id as string, md };
  }

  it("rewrites only the chosen blocks and keeps the rest as it was", async () => {
    const { id, vid } = await withBody();
    // blocks: 0 書き出し, 1 ## その1, 2 公園, 3 ## その2, 4 桜, 5 ## まとめ, 6 締め
    const r = await post(`/drafts/${id}/versions/${vid}/revise`, { start: 4, end: 5, instruction: "半分に短くする" });
    expect(r.status).toBe(201);
    const nv = r.body.draft.versions.find((v: any) => v.id === r.body.version_id);
    expect(nv).toMatchObject({ kind: "body", status: "proposed", parent_id: vid, revision: { from: vid, start: 4, end: 5, instruction: "半分に短くする" } });
    const before = r.body.draft.versions.find((v: any) => v.id === vid).content.markdown.split("\n\n");
    const after = nv.content.markdown.split("\n\n");
    expect(after.length).toBe(before.length);
    after.forEach((b: string, i: number) => (i === 4 ? expect(b).not.toBe(before[i]) : expect(b).toBe(before[i])));
    expect(after[4]).toContain("半分に短くする");
    const g = r.body.draft.generations.at(-1);
    expect(g).toMatchObject({ kind: "revise", prompt_version: "revise-1+links-1+render-3" });
    // the version it came from is kept as it was
    expect(before[4]).toBe("桜の段落。\n長めに続く。");
  });

  it("keeps locked blocks out of revision, and the lock follows the block to new versions", async () => {
    const { id, vid } = await withBody();
    const l = await post(`/drafts/${id}/versions/${vid}/lock`, { block: 4, locked: true });
    expect(l.status).toBe(200);
    expect(l.body.versions.find((v: any) => v.id === vid).locked_blocks).toEqual([4]);
    expect((await post(`/drafts/${id}/versions/${vid}/revise`, { start: 3, end: 5, instruction: "短く" })).status).toBe(409);
    // a revision elsewhere: the locked block is unchanged and still locked in the new version
    const r = await post(`/drafts/${id}/versions/${vid}/revise`, { start: 2, end: 3, instruction: "短く" });
    expect(r.status).toBe(201);
    expect(r.body.draft.versions.find((v: any) => v.id === r.body.version_id).locked_blocks).toEqual([4]);
    // unlocked, it can be revised
    await post(`/drafts/${id}/versions/${vid}/lock`, { block: 4, locked: false });
    expect((await post(`/drafts/${id}/versions/${vid}/revise`, { start: 4, end: 5, instruction: "短く" })).status).toBe(201);
    expect((await post(`/drafts/${id}/versions/${vid}/lock`, { block: 99, locked: true })).status).toBe(400);
  });

  it("gives blocks IDs that survive edits, revisions and moves", async () => {
    const { id, vid } = await withBody();
    const ids = (d: any, v: string) => d.versions.find((x: any) => x.id === v).block_ids as string[];
    const d0 = (await json(`/drafts/${id}`)).body;
    const base = ids(d0, vid);
    expect(base).toHaveLength(7);
    expect(new Set(base).size).toBe(7);

    // a revision of block 4 keeps every ID, the rewritten block's included
    const r = await post(`/drafts/${id}/versions/${vid}/revise`, { start: 4, end: 5, instruction: "短く" });
    expect(ids(r.body.draft, r.body.version_id)).toEqual(base);

    // move the chapter その2 (blocks 3-4) above その1 (blocks 1-2)
    await post(`/drafts/${id}/versions/${vid}/lock`, { block: 4, locked: true });
    const m = await post(`/drafts/${id}/versions/${vid}/move`, { start: 3, end: 5, to: 1 });
    expect(m.status).toBe(201);
    const mv = m.body.draft.versions.find((x: any) => x.id === m.body.version_id);
    expect(mv).toMatchObject({ kind: "body", status: "proposed", parent_id: vid, locked_blocks: [2], moved: true });
    expect(mv.content.markdown).toBe("書き出しの段落。\n\n## その2\n\n桜の段落。\n長めに続く。\n\n## その1\n\n公園の段落。\n\n## まとめ\n\n締めの段落。");
    expect(ids(m.body.draft, mv.id)).toEqual([base[0], base[3], base[4], base[1], base[2], base[5], base[6]]);
    const ev = (await json(`/drafts/${id}/feedback`)).body.events.find((e: any) => e.action === "move");
    expect(ev.note).toEqual({ from: vid, start: 3, end: 5, to: 1 });

    // a hand edit of one block keeps its ID; a new block gets a new one
    const md = mv.content.markdown.replace("公園の段落。", "公園の段落を直した。\n\n足した段落。");
    const e = await post(`/drafts/${id}/versions/${mv.id}/edit`, { content: { markdown: md } });
    const after = ids(e.body.draft, e.body.version_id);
    expect(after.slice(0, 5)).toEqual([base[0], base[3], base[4], base[1], base[2]]);
    expect(after[5]).toBe(`${e.body.version_id}.5`);
    expect(after.slice(6)).toEqual([base[5], base[6]]);

    for (const bad of [{ start: 3, end: 5, to: 4 }, { start: 3, end: 5, to: 5 }, { start: 0, end: 9, to: 0 }, { start: 1, end: 2 }]) {
      expect((await post(`/drafts/${id}/versions/${vid}/move`, bad)).status).toBe(400);
    }
  });

  it("checks a revision against the other blocks and only suggests", async () => {
    const { id, vid } = await withBody();
    const r = await post(`/drafts/${id}/versions/${vid}/revise`, { start: 4, end: 5, instruction: "二段に分ける\n\n後半" });
    const nv = r.body.version_id;
    const before = (await json(`/drafts/${id}`)).body.versions.find((v: any) => v.id === nv).content.markdown;
    const c = await post(`/drafts/${id}/versions/${nv}/consistency`);
    expect(c.status).toBe(200);
    // the rewritten range grew to two blocks; the issue inside it is dropped
    expect(c.body).toMatchObject({ start: 4, end: 6 });
    expect(c.body.issues).toEqual([{ block: 0, kind: "duplicate", problem: "直した段落と同じことを書いている", suggestion: "重なる部分を削る", locked: false }]);
    const after = (await json(`/drafts/${id}`)).body;
    expect(after.versions.find((v: any) => v.id === nv).content.markdown).toBe(before);
    expect(after.generations.at(-1)).toMatchObject({ kind: "consistency", prompt_version: "consistency-1" });
    // a version that is not a revision needs a range
    expect((await post(`/drafts/${id}/versions/${vid}/consistency`)).status).toBe(400);
    expect((await post(`/drafts/${id}/versions/${vid}/consistency`, { start: 2, end: 3 })).body.issues[0].block).toBe(0);
  });

  it("undoes an approved change: the version it came from is approved again, the change rejected", async () => {
    const { id, vid } = await withBody();
    await post(`/drafts/${id}/versions/${vid}/approve`);
    const r = await post(`/drafts/${id}/versions/${vid}/revise`, { start: 4, end: 5, instruction: "短く" });
    const nv = r.body.version_id;
    // only the approved version can be undone
    expect((await post(`/drafts/${id}/versions/${nv}/undo`)).status).toBe(409);
    await post(`/drafts/${id}/versions/${nv}/approve`);
    const u = await post(`/drafts/${id}/versions/${nv}/undo`);
    expect(u.status).toBe(200);
    expect(u.body.approved.body).toBe(vid);
    expect(u.body.versions.find((v: any) => v.id === nv).status).toBe("rejected");
    // a generated body was not made from another version
    const gen = u.body.versions.find((v: any) => v.kind === "body" && !v.parent_id);
    await post(`/drafts/${id}/versions/${gen.id}/approve`);
    expect((await post(`/drafts/${id}/versions/${gen.id}/undo`)).status).toBe(409);
  });

  it("rewrites the whole body when every block is picked, and keeps the version it came from", async () => {
    const { id, vid, md } = await withBody();
    const n = md.trim().split("\n\n").length;
    const r = await post(`/drafts/${id}/versions/${vid}/revise`, { start: 0, end: n, instruction: "内容はそのままで、箇条書きでメモっぽく" });
    expect(r.status).toBe(201);
    const nv = r.body.draft.versions.find((v: any) => v.id === r.body.version_id);
    expect(nv.revision).toMatchObject({ start: 0, end: n });
    expect(nv.content.markdown).toContain("箇条書きでメモっぽく");
    expect(r.body.draft.versions.find((v: any) => v.id === vid).content.markdown.trim()).toBe(md.trim());
  });

  it("checks the range, the instruction and the kind", async () => {
    const { id, vid } = await withBody();
    for (const b of [{ start: 3, end: 3, instruction: "x" }, { start: -1, end: 1, instruction: "x" }, { start: 0, end: 99, instruction: "x" }, { start: 0, end: 1, instruction: " " }]) {
      expect((await post(`/drafts/${id}/versions/${vid}/revise`, b)).status).toBe(400);
    }
    const plan = (await json(`/drafts/${id}`)).body.versions.find((v: any) => v.kind === "plan");
    expect((await post(`/drafts/${id}/versions/${plan.id}/revise`, { start: 0, end: 1, instruction: "x" })).status).toBe(400);
  });
});

describe("complete, feedback and stale writes", () => {
  it("finishes with the approved body and exports the feedback with the revision's instruction", async () => {
    const d = (await post("/drafts", brief)).body;
    expect((await post(`/drafts/${d.id}/complete`)).status).toBe(409);
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const [o] = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${o}/approve`);
    const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
    const e = await post(`/drafts/${d.id}/versions/${b}/edit`, { content: { markdown: "一段目。\n\n二段目。\n" } });
    const r = await post(`/drafts/${d.id}/versions/${e.body.version_id}/revise`, { start: 1, end: 2, instruction: "短く" });
    await post(`/drafts/${d.id}/versions/${r.body.version_id}/approve`);
    const c = await post(`/drafts/${d.id}/complete`);
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ stage: "done", completed: { body: r.body.version_id } });
    const f = (await json(`/drafts/${d.id}/feedback`)).body;
    expect(f).toMatchObject({ format: "feedback-1", stage: "done", brief: { theme: brief.theme } });
    expect(f.final_markdown).toContain("一段目。");
    expect(f.events.map((x: any) => x.action)).toEqual(expect.arrayContaining(["edit", "revise", "approve", "complete"]));
    expect(f.events.find((x: any) => x.action === "revise").note).toMatchObject({ start: 1, end: 2, instruction: "短く" });
    expect(f.generations.some((g: any) => g.kind === "revise" && g.output)).toBe(true);
  });

  it("suggests titles for the approved body and keeps the chosen one apart from the plan", async () => {
    const d = (await post("/drafts", brief)).body;
    expect((await post(`/drafts/${d.id}/title/suggest`)).status).toBe(409);
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const planTitle = (await json(`/drafts/${d.id}`)).body.title;
    expect(planTitle).toContain(brief.theme);
    const [o] = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${o}/approve`);
    const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${b}/approve`);
    const s = await post(`/drafts/${d.id}/title/suggest`, { instruction: "短く" });
    expect(s.status).toBe(200);
    expect(s.body.titles.length).toBe(3);
    expect(s.body.titles[0]).toContain("短く");
    const put = (data: unknown) => json(`/drafts/${d.id}/title`, { method: "PUT", body: JSON.stringify(data) });
    const t = await put({ title: s.body.titles[1], generation_id: s.body.generation_id });
    expect(t.body).toMatchObject({ title: s.body.titles[1], title_set: true, stage: "proofread" }); // the body is not stale
    expect((await put({ title: " " })).status).toBe(400);
    expect((await put({ title: null })).body).toMatchObject({ title: planTitle, title_set: false });
    const f = (await json(`/drafts/${d.id}/feedback`)).body;
    expect(f.events.filter((e: any) => e.action === "title").map((e: any) => e.note.to)).toEqual([s.body.titles[1], null]);
    expect(f.generations.some((g: any) => g.kind === "title")).toBe(true);
  });

  it("refuses a write made from a view older than the draft", async () => {
    const d = (await post("/drafts", brief)).body;
    const seen = d.updated_at;
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    const stale = await json(`/drafts/${d.id}/versions/${p}/approve`, { method: "POST", body: "{}", headers: { "If-Match": seen } });
    expect(stale.status).toBe(409);
    const now = (await json(`/drafts/${d.id}`)).body.updated_at;
    const ok = await json(`/drafts/${d.id}/versions/${p}/approve`, { method: "POST", body: "{}", headers: { "If-Match": now } });
    expect(ok.status).toBe(200);
  });
});

describe("feedback sync and metrics (Phase 7)", () => {
  async function finished(md = "一段目。\n\n二段目。\n") {
    const d = (await post("/drafts", brief)).body;
    for (const k of ["plan", "outline"]) {
      const [v] = (await post(`/drafts/${d.id}/${k}/generate`)).body.version_ids;
      await post(`/drafts/${d.id}/versions/${v}/approve`);
    }
    const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
    const e = await post(`/drafts/${d.id}/versions/${b}/edit`, { content: { markdown: md } });
    await post(`/drafts/${d.id}/versions/${e.body.version_id}/approve`);
    await post(`/drafts/${d.id}/complete`);
    return d.id as string;
  }
  const pull = (after: number) => json(`/sync/feedback?after=${after}`);

  it("hands out the log after a cursor, the same on a retry, and counts what is not acknowledged", async () => {
    const start = (await json("/sync/status")).body.cursor;
    const base = (await pull(0)).body.events.at(-1)?.seq ?? 0;
    const id = await finished();
    const a = await pull(base);
    expect(a.body.events.map((e: any) => e.type)).toEqual(["complete"]);
    const ev = a.body.events[0];
    expect(ev).toMatchObject({ draft_id: id, payload: { format: "feedback-1", stage: "done", metrics: { plan_first: true, outline_first: true, title_kept: true, steps: 1 } } });
    expect(ev.payload.metrics.edit_distance).toBeGreaterThan(0);
    expect((await pull(base)).body.events.map((e: any) => e.id)).toEqual([ev.id]); // a retry gets the same rows
    expect((await json("/sync/status")).body.pending).toBeGreaterThan(0);
    const acked = await post("/sync/ack", { cursor: a.body.cursor });
    expect(acked.body).toMatchObject({ cursor: a.body.cursor, pending: 0 });
    expect((await post("/sync/ack", { cursor: start })).body.cursor).toBe(a.body.cursor); // never goes back
    expect((await post("/sync/ack", { cursor: a.body.cursor + 100 })).status).toBe(400);

    // exclusion, un-completion and deletion are logged too; deletion drops the stored text
    await json(`/drafts/${id}/learning`, { method: "PUT", body: JSON.stringify({ include: false }) });
    await post(`/drafts/${id}/uncomplete`);
    await call(`/drafts/${id}`, { method: "DELETE" });
    const b = await pull(a.body.cursor);
    expect(b.body.events.map((e: any) => e.type)).toEqual(["exclude", "uncomplete", "delete"]);
    expect((await pull(base)).body.events[0].payload).toBeNull();
    expect((await json("/sync/status")).body.pending).toBe(3);
  });

  it("records the local side's scheduled rounds, keeps the newest, and refuses a malformed one", async () => {
    await env.DB.prepare("DELETE FROM sync_runs").run();
    expect((await json("/sync/status")).body).toMatchObject({ last_run: null, last_ok_at: null });
    const round = (ok: boolean, at: string) => ({
      started_at: at,
      finished_at: at,
      ok,
      steps: {
        pull: { ok: true, added: 2, cursor: 9 },
        learn: ok ? { ok: true, read: 1, waiting: 0, text: "x".repeat(400) } : { ok: false, error: "LLMError: quota" },
        screen: { ok: true, applied: 0, failed: 0, pushed: 3, nested: { no: 1 } },
        other: { ok: true },
      },
      pending_preferences: 3,
    });
    expect((await post("/sync/runs", round(true, "2026-12-14T05:30:00+00:00"))).status).toBe(201);
    const failed = await post("/sync/runs", round(false, "2026-12-15T05:30:00+00:00"));
    expect(failed.body.run).toMatchObject({ ok: false, steps: { learn: { ok: false, error: "LLMError: quota" } } });
    const st = (await json("/sync/status")).body;
    expect(st.last_run.finished_at).toBe("2026-12-15T05:30:00+00:00");
    expect(st.last_ok_at).toBe("2026-12-14T05:30:00+00:00");
    const [, first] = (await json("/sync/runs")).body.runs;
    expect(Object.keys(first.steps)).toEqual(["pull", "learn", "screen"]); // only the known steps
    expect(first.steps.learn.text).toHaveLength(300);
    expect(first.steps.screen.nested).toBeUndefined();

    for (const bad of [{}, { ...round(true, "yesterday") }, { ...round(true, "2026-12-14T05:30:00Z"), steps: { pull: { added: 1 } } }]) {
      expect((await post("/sync/runs", bad)).status).toBe(400);
    }
    for (let i = 0; i < sync.KEEP_RUNS + 2; i++) await post("/sync/runs", round(true, "2026-12-16T05:30:00Z"));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sync_runs").first<{ n: number }>())?.n).toBe(sync.KEEP_RUNS);
  });

  it("rates a completed article and counts the ratings per artifact", async () => {
    const base = (await pull(0)).body.events.at(-1)?.seq ?? 0;
    const id = await finished();
    const rate = (data: unknown) => json(`/drafts/${id}/rating`, { method: "PUT", body: JSON.stringify(data) });
    expect((await rate({ score: 6 })).status).toBe(400);
    expect((await rate({ score: 2.5 })).status).toBe(400);
    const r = await rate({ score: 4, note: "  語尾が自分らしい  " });
    expect(r.body.rating).toMatchObject({ score: 4, note: "語尾が自分らしい" });
    const ev = (await json("/evaluation")).body;
    const artifact = r.body.artifact_id;
    expect(ev.ratings[artifact].n).toBeGreaterThanOrEqual(1);
    expect(ev.ratings[artifact].counts).toHaveLength(5);
    const log = (await pull(base)).body.events;
    expect(log.map((e: any) => e.type)).toEqual(["complete", "rate"]);
    expect(log[1].payload).toMatchObject({ score: 4, note: "語尾が自分らしい", artifact_id: artifact });
    expect((await json("/metrics")).body.drafts.find((d: any) => d.id === id).rating).toBe(4);
    // taking it back, and un-completing, clear the rating
    expect((await rate({ score: null })).body.rating).toBeNull();
    await rate({ score: 5 });
    await post(`/drafts/${id}/uncomplete`);
    expect((await json(`/drafts/${id}`)).body.rating).toBeNull();
    expect((await rate({ score: 3 })).status).toBe(409);
  });

  it("breaks the burden down by how hard the subject was", async () => {
    const base = (await pull(0)).body.events.at(-1)?.seq ?? 0;
    const hard = await finished();
    const unset = await finished();
    const set = (id: string, data: unknown) => json(`/drafts/${id}/difficulty`, { method: "PUT", body: JSON.stringify(data) });
    expect((await set(hard, { difficulty: 4 })).status).toBe(400);
    expect((await set(hard, { difficulty: "3" })).status).toBe(400);
    expect((await set(hard, { difficulty: 3 })).body.difficulty).toBe(3);
    const m = (await json("/metrics")).body;
    expect(m.drafts.find((d: any) => d.id === hard).difficulty).toBe(3);
    expect(m.drafts.find((d: any) => d.id === unset).difficulty).toBeNull();
    const keys = m.by.difficulty.map((g: any) => g.key);
    expect(keys).toContain("3");
    expect(keys.indexOf("3")).toBeLessThan(keys.indexOf("none")); // easy to hard, then the unset
    expect((await json(`/drafts/${hard}/feedback`)).body.difficulty).toBe(3);
    // it is of the subject: un-completing keeps it, and it does not go to the learning log
    await post(`/drafts/${hard}/uncomplete`);
    expect((await json(`/drafts/${hard}`)).body.difficulty).toBe(3);
    expect((await set(hard, { difficulty: null })).body.difficulty).toBeNull();
    expect((await pull(base)).body.events.map((e: any) => e.type)).not.toContain("difficulty");
  });

  it("runs a draft to its body in one go, marking the approvals as automatic", async () => {
    const d = (await post("/drafts", brief)).body;
    const r = await post(`/drafts/${d.id}/run`);
    expect(r.status).toBe(200);
    expect(r.body.steps.map((s: any) => s.kind)).toEqual(["plan", "outline", "body"]);
    expect(r.body.draft.stage).toBe("proofread");
    expect(versionsOf(r.body.draft, "plan")).toHaveLength(1); // one candidate, not three
    const approvals = await env.DB.prepare("SELECT note FROM draft_events WHERE draft_id = ? AND action = 'approve'").bind(d.id).all<{ note: string }>();
    expect(approvals.results.map((x) => x.note)).toEqual([drafts.AUTO_APPROVAL, drafts.AUTO_APPROVAL, drafts.AUTO_APPROVAL]);
    // nothing left to run: it stops before proofreading
    expect((await post(`/drafts/${d.id}/run`)).body.steps).toEqual([]);

    // from the middle: the author's own plan stays, and only the rest is generated
    const e = (await post("/drafts", brief)).body;
    const plans = (await post(`/drafts/${e.id}/plan/generate`)).body.version_ids;
    // proposals the author has not decided on are theirs
    expect((await post(`/drafts/${e.id}/run`)).status).toBe(409);
    await post(`/drafts/${e.id}/versions/${plans[2]}/approve`);
    const r2 = await post(`/drafts/${e.id}/run`);
    expect(r2.body.steps.map((s: any) => s.kind)).toEqual(["outline", "body"]);
    expect(r2.body.draft.approved.plan).toBe(plans[2]);

    // the dashboard tells the batch drafts apart
    await post(`/drafts/${d.id}/complete`);
    const m = (await json("/metrics")).body;
    expect(m.drafts.find((x: any) => x.id === d.id).batch).toBe(true);
    expect(m.by.flow.map((g: any) => g.key)).toContain("batch");
  });

  it("pages the log", async () => {
    const base = (await pull(0)).body.events.at(-1)?.seq ?? 0;
    await finished();
    await finished();
    const p1 = await json(`/sync/feedback?after=${base}&limit=1`);
    expect(p1.body).toMatchObject({ more: true });
    const p2 = await json(`/sync/feedback?after=${p1.body.cursor}&limit=1`);
    expect(p2.body.more).toBe(false);
    expect(p2.body.events[0].seq).toBeGreaterThan(p1.body.events[0].seq);
  });

  it("reports the proofreading burden of completed drafts", async () => {
    const id = await finished("同じ。\n");
    const m = (await json("/metrics")).body;
    const row = m.drafts.find((d: any) => d.id === id);
    expect(row).toMatchObject({ theme: brief.theme, learning_excluded: false, metrics: { revisions: 0, revisions_kept: 0 } });
    expect(m.by.length).toEqual([{ key: "〜1500字", n: m.drafts.length, edit_distance: expect.any(Number), proofread_minutes: expect.any(Number), revisions_kept: null }]);
    expect(m.by.mode.map((g: any) => g.key)).toContain("auto");
    expect(m.by.artifact.reduce((a: number, g: any) => a + g.n, 0)).toBe(m.drafts.length);
    expect(m.sync).toHaveProperty("pending");
    expect(m).toHaveProperty("active_artifact");
  });
});

describe("fact check", () => {
  it("says where each fact in a body is backed: the brief, a past article, or nothing", async () => {
    const d = (await post("/drafts", brief)).body;
    const [p] = (await post(`/drafts/${d.id}/plan/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const [o] = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${o}/approve`);
    const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
    const past = (await json("/articles?limit=1")).body.articles[0];
    const pastText = (await json(`/articles/${past.id}`)).body.text as string;
    const word = pastText.match(/[ァ-ヴー]{5,}|[A-Za-z]{4,}/u)?.[0];
    const md = `近所の公園を歩いた。整骨院に週に三度通い、「もう大丈夫」と言われた。${word ?? ""}`;
    const e = await post(`/drafts/${d.id}/versions/${b}/edit`, { content: { markdown: md } });
    const r = await json(`/drafts/${d.id}/versions/${e.body.version_id}/facts`);
    expect(r.status).toBe(200);
    const src = Object.fromEntries(r.body.facts.map((f: any) => [f.text, f.source]));
    expect(src["整骨院"]).toBe("unknown");
    expect(src["週に三度"]).toBe("unknown");
    expect(src["「もう大丈夫」"]).toBe("unknown");
    if (word && !src[word]) throw new Error(`${word} not found`);
    if (word) expect(["past", "brief"]).toContain(src[word]);
    expect((await json(`/drafts/${d.id}/versions/${p}/facts`)).status).toBe(400); // bodies only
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

describe("settings", () => {
  const put = (data: unknown) => json("/settings", { method: "PUT", body: JSON.stringify(data) });
  it("has defaults, changes only what is sent, and refuses bad values", async () => {
    expect((await json("/settings")).body).toEqual({ format: "markdown", hatena: { heading_space: false, list_space: false } });
    expect((await put({ format: "hatena", hatena: { list_space: true } })).body).toEqual({ format: "hatena", hatena: { heading_space: false, list_space: true } });
    expect((await put({ hatena: { heading_space: true } })).body).toEqual({ format: "hatena", hatena: { heading_space: true, list_space: true } });
    expect((await json("/settings")).body.hatena).toEqual({ heading_space: true, list_space: true });
    for (const bad of [{ format: "html" }, { hatena: { list_space: "yes" } }, { hatena: { other: true } }, { color: "red" }, [], null]) {
      expect((await put(bad)).status).toBe(400);
    }
  });
});

describe("下書き・メモ", () => {
  it("keeps a memo in the brief, uses it in every stage, and counts its facts as the brief's", async () => {
    const memo = "書き出しだけ書いた。\n\n整骨院に週に三度通った話を入れたい。";
    const d = (await post("/drafts", { ...brief, memo: `  ${memo}\n` })).body;
    expect(d.brief.memo).toBe(memo);
    const g = await post(`/drafts/${d.id}/plan/generate`);
    const [p] = g.body.version_ids;
    await post(`/drafts/${d.id}/versions/${p}/approve`);
    const [o] = (await post(`/drafts/${d.id}/outline/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${o}/approve`);
    const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
    const v = (await json(`/drafts/${d.id}`)).body;
    expect(v.generations.map((x: any) => x.prompt_version.includes("+memo-1"))).toEqual([true, true, true]);
    const e = await post(`/drafts/${d.id}/versions/${b}/edit`, { content: { markdown: "整骨院に週に三度通った。\n" } });
    const facts = (await json(`/drafts/${d.id}/versions/${e.body.version_id}/facts`)).body.facts;
    expect(Object.fromEntries(facts.map((f: any) => [f.text, f.source]))).toMatchObject({ 整骨院: "brief", 週に三度: "brief" });
  });

  it("leaves prompts without a memo as they were, and refuses a bad memo", async () => {
    const d = (await post("/drafts", { ...brief, memo: "   " })).body;
    expect(d.brief).not.toHaveProperty("memo");
    await post(`/drafts/${d.id}/plan/generate`);
    expect((await json(`/drafts/${d.id}`)).body.generations[0].prompt_version).not.toContain("memo");
    expect((await post("/drafts", { ...brief, memo: 3 })).status).toBe(400);
    expect((await post("/drafts", { ...brief, memo: "あ".repeat(20001) })).status).toBe(400);
  });
});

describe("preferences decided on the screen", () => {
  const cand = (id: string, status = "pending") => ({
    id,
    kind: "verbosity",
    text: `好み ${id}`,
    status,
    mode: null,
    era: null,
    created_at: "2026-12-13T00:00:00Z",
    detail: { drafts: 2, explicit: 1, conflicts: [], evidence: [{ before: "前", after: "後", instruction: null }], where: { modes: {}, eras: {} } },
  });
  const put = (data: unknown) => json("/sync/preferences", { method: "PUT", body: JSON.stringify(data) });

  it("takes the local candidates, records decisions in order, and takes back the results", async () => {
    await env.DB.batch(["preference_decisions", "preference_candidates"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    expect((await put({ candidates: [cand("pref_1"), cand("pref_2", "approved")] })).body.candidates).toBe(2);
    expect((await put({ candidates: [{ ...cand("pref_x"), status: "maybe" }] })).status).toBe(400);
    let l = (await json("/preferences")).body;
    expect(l.candidates.map((c: any) => c.id)).toEqual(["pref_1", "pref_2"]); // pending first

    const prof = (await json("/profile")).body;
    expect((await post("/preferences/pref_1/decide", { action: "approve", text: "  言い直した好み " })).status).toBe(200);
    expect((await post("/preferences/pref_1/decide", { action: "scope", mode: prof.clusters[0].index, era: prof.eras[0] })).status).toBe(200);
    expect((await post("/preferences/pref_1/decide", { action: "scope", mode: 99 })).status).toBe(400);
    expect((await post("/preferences/pref_1/decide", { action: "edit" })).status).toBe(400);
    expect((await post("/preferences/pref_9/decide", { action: "reject" })).status).toBe(404);
    l = (await post("/preferences/pref_2/decide", { action: "disable" })).body;
    expect(l.candidates.find((c: any) => c.id === "pref_1").decisions.map((d: any) => d.action)).toEqual(["approve", "scope"]);

    // taking one back before the local side sees it
    const dis = l.candidates.find((c: any) => c.id === "pref_2").decisions[0];
    expect((await call(`/preferences/decisions/${dis.id}`, { method: "DELETE" })).status).toBe(200);

    const open = (await json("/sync/preference-decisions")).body.decisions;
    expect(open.map((d: any) => [d.action, d.text])).toEqual([
      ["approve", "言い直した好み"],
      ["scope", null],
    ]);
    await post("/sync/preference-decisions/ack", { results: [{ id: open[0].id, result: "ok" }, { id: open[1].id, result: "no era" }] });
    expect((await json("/sync/preference-decisions")).body.decisions).toEqual([]);
    // the failed one stays on the screen with why, until cleared
    l = (await json("/preferences")).body;
    expect(l.candidates.find((c: any) => c.id === "pref_1").decisions.map((d: any) => d.result)).toEqual(["no era"]);
  });
});
