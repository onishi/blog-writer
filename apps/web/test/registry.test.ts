import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../src/index.ts";

const [A, B] = env.FIXTURE_ARTIFACTS;
const BASE = "http://localhost/api";

const call = (path: string, init?: RequestInit) => app.request(`${BASE}${path}`, init, env);
const json = async (path: string, init?: RequestInit) => {
  const res = await call(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

async function upload(a: { id: string; files: Record<string, string> }, edit?: (path: string, data: Uint8Array) => Uint8Array) {
  for (const [path, b64] of Object.entries(a.files)) {
    const data = edit ? edit(path, bytes(b64)) : bytes(b64);
    const res = await call(`/artifacts/${a.id}/files/${path}`, { method: "PUT", body: data });
    expect(res.status, path).toBe(200);
  }
}

async function deploy(a: { id: string; files: Record<string, string> }) {
  await upload(a);
  const reg = await json(`/artifacts/${a.id}/register`, { method: "POST" });
  expect(reg.status).toBe(200);
  return reg.body;
}

const brief = { theme: "週末の散歩", key_points: ["近所の公園を歩いた", "桜が咲いていた"] };

beforeEach(async () => {
  // storage is not isolated per test with the plugin's defaults; start each test empty
  await env.DB.batch(
    ["draft_events", "generations", "draft_versions", "drafts", "artifact_events", "artifacts"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  const listed = await env.ARTIFACTS.list();
  for (const o of listed.objects) await env.ARTIFACTS.delete(o.key);
});

describe("artifact registry", () => {
  it("registers a verified artifact as staged, and activation needs a separate approval", async () => {
    const reg = await deploy(A);
    expect(reg.status).toBe("staged");
    expect((await json("/artifacts/active")).status).toBe(404);
    expect((await json("/prompt", { method: "POST", body: JSON.stringify(brief) })).status).toBe(404);
    const act = await json(`/artifacts/${A.id}/activate`, { method: "POST" });
    expect(act.body.status).toBe("active");
    const p = await json("/prompt", { method: "POST", body: JSON.stringify(brief) });
    expect(p.status).toBe(200);
    expect(p.body.artifact_id).toBe(A.id);
    expect(p.body.user).toContain("<brief>");
    expect(p.body.prompt_version).toBe("generate-2+render-3");
  });

  it("gives the evaluation behind each registered artifact, and none for an unregistered one", async () => {
    await deploy(A);
    await upload(B);
    const e = (await json("/evaluation")).body.artifacts;
    expect(e.map((x: any) => x.id)).toEqual([A.id]);
    expect(e[0].evaluation.schema_version).toBe("artifact-2");
    expect(Array.isArray(e[0].evaluation.stats)).toBe(true);
  });

  it("rejects a tampered artifact and keeps the current one active", async () => {
    await deploy(A);
    await json(`/artifacts/${A.id}/activate`, { method: "POST" });
    await upload(B, (path, data) => (path === "corpus/articles.jsonl" ? data.slice(0, data.length - 10) : data));
    const reg = await json(`/artifacts/${B.id}/register`, { method: "POST" });
    expect(reg.status).toBe(422);
    expect(reg.body.details.join("\n")).toContain("hash or size");
    expect((await json(`/artifacts/${B.id}`)).body.status).toBe("rejected");
    expect((await json(`/artifacts/${B.id}/activate`, { method: "POST" })).status).toBe(409);
    expect((await json("/artifacts/active")).body.id).toBe(A.id);
  });

  it("refuses files that are not in the contract, and changes to registered artifacts", async () => {
    expect((await call(`/artifacts/${A.id}/files/secret.txt`, { method: "PUT", body: "x" })).status).toBe(400);
    expect((await call(`/artifacts/not-an-id/files/manifest.json`, { method: "PUT", body: "x" })).status).toBe(400);
    await deploy(A);
    expect((await call(`/artifacts/${A.id}/files/manifest.json`, { method: "PUT", body: "{}" })).status).toBe(409);
  });

  it("switches versions, rolls back, and a pinned version keeps its prompt", async () => {
    await deploy(A);
    await deploy(B);
    await json(`/artifacts/${A.id}/activate`, { method: "POST" });
    const before = (await json("/prompt", { method: "POST", body: JSON.stringify(brief) })).body;
    await json(`/artifacts/${B.id}/activate`, { method: "POST", body: JSON.stringify({ note: "new profile" }) });
    expect((await json(`/artifacts/${A.id}`)).body.status).toBe("retired");
    const now = (await json("/prompt", { method: "POST", body: JSON.stringify(brief) })).body;
    expect(now.artifact_id).toBe(B.id);
    expect(now.user).not.toBe(before.user); // the fixture profiles differ, or this test proves nothing
    // a draft started on A keeps A while B is active
    const pinned = (await json("/prompt", { method: "POST", body: JSON.stringify({ ...brief, artifact_id: A.id }) })).body;
    expect(pinned.artifact_id).toBe(A.id);
    expect(pinned.user).toBe(before.user);
    // rollback brings A back, with its references (the index is the artifact's own)
    const rb = await json("/artifacts/rollback", { method: "POST" });
    expect(rb.body.id).toBe(A.id);
    const after = (await json("/prompt", { method: "POST", body: JSON.stringify(brief) })).body;
    expect(after.user).toBe(before.user);
    expect(after.references).toEqual(before.references);
    // A replaced nothing: no further rollback
    expect((await json("/artifacts/rollback", { method: "POST" })).status).toBe(409);
    const history = (await json(`/artifacts/${A.id}`)).body.events.map((e: any) => e.action);
    expect(history).toEqual(["upload", "register", "activate", "rollback"]);
  });

  it("keeps the current artifact when the new one's files are gone from storage", async () => {
    await deploy(A);
    await deploy(B);
    await json(`/artifacts/${A.id}/activate`, { method: "POST" });
    await env.ARTIFACTS.delete(`artifacts/${B.id}/corpus/chunks.jsonl`);
    const act = await json(`/artifacts/${B.id}/activate`, { method: "POST" });
    expect(act.status).toBe(422);
    expect((await json("/artifacts/active")).body.id).toBe(A.id);
  });

  it("refuses unknown modes and aspects in a prompt request", async () => {
    await deploy(A);
    await json(`/artifacts/${A.id}/activate`, { method: "POST" });
    expect((await json("/prompt", { method: "POST", body: JSON.stringify({ ...brief, mode: 99 }) })).status).toBe(400);
    expect((await json("/prompt", { method: "POST", body: "nope" })).status).toBe(400);
  });
});
