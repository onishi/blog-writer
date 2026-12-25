import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index.ts";
import * as hatena from "../src/hatena.ts";

const [A] = env.FIXTURE_ARTIFACTS;
const BASE = "http://localhost/api";
const json = async (path: string, init?: RequestInit, e: object = env) => {
  const res = await app.request(`${BASE}${path}`, init, e);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, data: unknown = {}) => json(path, { method: "POST", body: JSON.stringify(data) });
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const brief = { theme: "週末の散歩", key_points: ["近所の公園を歩いた"], target_length: 1200 };
const withHatena = { ...env, HATENA_ID: "me", HATENA_BLOG_ID: "me.hatenablog.com", HATENA_API_KEY: "key" } as typeof env;
const EDIT = "https://blog.hatena.ne.jp/me/me.hatenablog.com/atom/entry/123";

beforeEach(async () => {
  await env.DB.batch(
    ["draft_events", "generations", "draft_versions", "drafts", "artifact_events", "artifacts", "settings"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  for (const o of (await env.ARTIFACTS.list()).objects) await env.ARTIFACTS.delete(o.key);
  for (const [path, b64] of Object.entries(A.files)) {
    await app.request(`${BASE}/artifacts/${A.id}/files/${path}`, { method: "PUT", body: bytes(b64) }, env);
  }
  await post(`/artifacts/${A.id}/register`);
  await post(`/artifacts/${A.id}/activate`);
});

async function draft(complete = true) {
  const d = (await post("/drafts", brief)).body;
  for (const k of ["plan", "outline"]) {
    const [v] = (await post(`/drafts/${d.id}/${k}/generate`)).body.version_ids;
    await post(`/drafts/${d.id}/versions/${v}/approve`);
  }
  const [b] = (await post(`/drafts/${d.id}/body/generate`)).body.version_ids;
  const e = await post(`/drafts/${d.id}/versions/${b}/edit`, { content: { markdown: "## 公園\n\n歩いた & 見た <桜>。\n" } });
  await post(`/drafts/${d.id}/versions/${e.body.version_id}/approve`);
  if (complete) await post(`/drafts/${d.id}/complete`);
  return d.id as string;
}

function entry(draft: boolean, preview = true) {
  return (
    `<entry xmlns="http://www.w3.org/2005/Atom" xmlns:app="http://www.w3.org/2007/app"><link rel="edit" href="${EDIT}"/>` +
    `<link rel="alternate" type="text/html" href="https://me.hatenablog.com/entry/2026/12/25/1"/>` +
    (preview ? `<link href="https://me.hatenablog.com/draft/abc?x=1&amp;y=2" rel="preview"/>` : "") +
    `<app:control><app:draft>${draft ? "yes" : "no"}</app:draft></app:control></entry>`
  );
}

/** A stand-in for はてなブログ: records requests, answers from `reply`. */
function blog(reply: (method: string, url: string) => Response) {
  const calls: { method: string; url: string; body: string; auth: string | null }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url, body: String(init.body ?? ""), auth: new Headers(init.headers).get("Authorization") });
    return reply(init.method!, url);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("はてなブログへの下書き投稿", () => {
  it("sends a completed article as a draft with a preview, in the settings' format", async () => {
    const id = await draft();
    const b = blog(() => new Response(entry(true), { status: 201 }));
    const r = await hatena.post(withHatena, id, "me", b.fetcher);
    expect(r.action).toBe("create");
    expect(b.calls).toHaveLength(1);
    const [c] = b.calls;
    expect(c.method).toBe("POST");
    expect(c.url).toBe("https://blog.hatena.ne.jp/me/me.hatenablog.com/atom/entry");
    expect(c.auth).toBe("Basic " + btoa("me:key"));
    expect(c.body).toContain("<app:draft>yes</app:draft>");
    expect(c.body).toContain("<app:preview>yes</app:preview>");
    expect(c.body).toContain("## 公園\n\n歩いた &amp; 見た &lt;桜&gt;。"); // Markdown, escaped
    expect(r.draft.hatena.sent).toMatchObject({ url: "https://me.hatenablog.com/entry/2026/12/25/1", preview: "https://me.hatenablog.com/draft/abc?x=1&y=2" });

    // はてな記法 when the settings say so
    await json("/settings", { method: "PUT", body: JSON.stringify({ format: "hatena" }) });
    const b2 = blog((m) => new Response(entry(true), { status: m === "GET" ? 200 : 200 }));
    const r2 = await hatena.post(withHatena, id, "me", b2.fetcher);
    expect(r2.action).toBe("update");
    expect(b2.calls.map((x) => `${x.method} ${x.url}`)).toEqual([`GET ${EDIT}`, `PUT ${EDIT}`]);
    expect(b2.calls[1].body).toContain("*公園");
  });

  it("does not touch an entry that has been published since", async () => {
    const id = await draft();
    await hatena.post(withHatena, id, "me", blog(() => new Response(entry(true), { status: 201 })).fetcher);
    const b = blog(() => new Response(entry(false), { status: 200 }));
    await expect(hatena.post(withHatena, id, "me", b.fetcher)).rejects.toMatchObject({ status: 409 });
    expect(b.calls.map((x) => x.method)).toEqual(["GET"]);
  });

  it("makes a new draft when the old one was deleted on はてなブログ", async () => {
    const id = await draft();
    await hatena.post(withHatena, id, "me", blog(() => new Response(entry(true), { status: 201 })).fetcher);
    const b = blog((m) => (m === "GET" ? new Response("", { status: 404 }) : new Response(entry(true), { status: 201 })));
    expect((await hatena.post(withHatena, id, "me", b.fetcher)).action).toBe("create");
    expect(b.calls.map((x) => x.method)).toEqual(["GET", "POST"]);
  });

  it("refuses an article that is not completed, and works only when configured", async () => {
    const id = await draft(false);
    const b = blog(() => new Response(entry(true), { status: 201 }));
    await expect(hatena.post(withHatena, id, "me", b.fetcher)).rejects.toMatchObject({ status: 409 });
    expect(b.calls).toHaveLength(0);
    const done = await draft();
    await expect(hatena.post(env, done, "me", b.fetcher)).rejects.toMatchObject({ status: 503 });
    expect((await json(`/drafts/${done}`)).body.hatena).toEqual({ configured: false, sent: null });
    expect((await json(`/drafts/${done}`, undefined, withHatena)).body.hatena.configured).toBe(true);
  });

  it("reports a wrong key plainly", async () => {
    const id = await draft();
    const b = blog(() => new Response("", { status: 401 }));
    await expect(hatena.post(withHatena, id, "me", b.fetcher)).rejects.toThrow(/API キー/);
  });

  it("reads links in any attribute order", () => {
    expect(hatena.parseEntry(entry(true, false))).toEqual({ edit: EDIT, url: "https://me.hatenablog.com/entry/2026/12/25/1", preview: null, draft: true });
  });
});
