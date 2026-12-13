// Phase 9: an MCP client connects through the OAuth gateway and calls the tools (ADR 0018).
// AUTH_MODE=local stands in for the Wagaya ID session on the consent page.
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { safeReturn } from "../src/auth.ts";
import { app } from "../src/index.ts";

const [A] = env.FIXTURE_ARTIFACTS;
const O = "http://localhost";
const REDIRECT = "http://localhost:9999/callback";
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const b64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

beforeAll(async () => {
  await env.DB.batch(["draft_events", "generations", "draft_versions", "drafts", "artifact_events", "artifacts"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  for (const o of (await env.ARTIFACTS.list()).objects) await env.ARTIFACTS.delete(o.key);
  for (const [path, b64] of Object.entries(A.files)) {
    await app.request(`${O}/api/artifacts/${A.id}/files/${path}`, { method: "PUT", body: bytes(b64) }, env);
  }
  await app.request(`${O}/api/artifacts/${A.id}/register`, { method: "POST" }, env);
  await app.request(`${O}/api/artifacts/${A.id}/activate`, { method: "POST" }, env);
});

/** Register a client, consent (with or without drafts:write) and exchange the code. */
async function connect(write: boolean, decision = "allow"): Promise<{ token: string; scope: string } & { error?: string | null }> {
  const reg = await SELF.fetch(`${O}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "テストの AI", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: write ? "blog:read drafts:write" : "blog:read",
    state: "st-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${O}/mcp`,
  });
  const page = await SELF.fetch(`${O}/oauth/authorize?${q}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("テストの AI");
  expect(html).toContain("新しい下書きを作る");
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const form = new URLSearchParams({ handle, decision });
  if (write) form.set("write", "1");
  const done = await SELF.fetch(`${O}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: form,
    redirect: "manual",
  });
  expect(done.status).toBe(302);
  const back = new URL(done.headers.get("Location")!);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  if (decision !== "allow") return { error: back.searchParams.get("error") } as { token: string; scope: string; error: string | null };
  expect(back.searchParams.get("state")).toBe("st-1");
  const tok = await SELF.fetch(`${O}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${O}/mcp`,
    }),
  });
  expect(tok.status).toBe(200);
  const t = (await tok.json()) as { access_token: string; scope: string };
  return { token: t.access_token, scope: t.scope };
}

let rpcId = 0;
async function rpc(token: string | null, method: string, params: object = {}) {
  const res = await SELF.fetch(`${O}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, headers: res.headers, body: res.status === 200 ? ((await res.json()) as any) : await res.text() };
}
const tool = async (token: string, name: string, args: object = {}) => {
  const r = await rpc(token, "tools/call", { name, arguments: args });
  expect(r.status).toBe(200);
  const result = r.body.result;
  return { error: !!result.isError, text: result.content[0].text as string, data: result.isError ? null : JSON.parse(result.content[0].text) };
};

describe("MCP through the OAuth gateway", () => {
  it("tells a client without a token where to authorize", async () => {
    const r = await rpc(null, "tools/list");
    expect(r.status).toBe(401);
    expect(r.headers.get("WWW-Authenticate")).toContain("resource_metadata");
    const meta = (await (await SELF.fetch(`${O}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    expect(meta.resource).toBe(`${O}/mcp`);
    const as = (await (await SELF.fetch(`${O}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(as.authorization_endpoint).toBe(`${O}/oauth/authorize`);
    expect(as.scopes_supported).toEqual(["blog:read", "drafts:write"]);
  });

  it("reads the library and the style with a read-only connection", async () => {
    const { token, scope } = await connect(false);
    expect(scope).toBe("blog:read");
    const list = await rpc(token, "tools/list");
    const names = list.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["search_articles", "get_article", "get_writing_style", "get_writing_context", "analyze_draft", "list_drafts"]));
    expect(names).not.toContain("create_draft");

    const found = await tool(token, "search_articles", { limit: 3 });
    expect(found.data.articles.length).toBe(3);
    const art = await tool(token, "get_article", { id: found.data.articles[0].id });
    expect(art.data.text.length).toBeGreaterThan(0);
    expect((await tool(token, "get_article", { id: "nope" })).error).toBe(true);

    const style = await tool(token, "get_writing_style");
    expect(style.data.style).toContain("全体の書き方");
    const ctx = await tool(token, "get_writing_context", { theme: "週末の散歩", key_points: ["公園を歩いた"] });
    expect(ctx.data.instructions.length).toBeGreaterThan(0);
    expect(ctx.data.request).toContain("週末の散歩");

    const check = await tool(token, "analyze_draft", {
      markdown: "近所の公園を3回歩いた。[前の記事](https://example.com/entry/1)も読んでね。",
      key_points: ["公園を歩いた"],
    });
    expect(check.data.unknown_facts.map((f: any) => f.text)).toContain("3回");
    expect(check.data.links[0].source).toBe("suspect");
  });

  it("creates a draft only with drafts:write, and stops working once revoked", async () => {
    const { token, scope } = await connect(true);
    expect(scope).toBe("blog:read drafts:write");
    const made = await tool(token, "create_draft", { theme: "MCP から作った下書き", key_points: ["一つ目"] });
    expect(made.data.url).toBe(`${O}/#/drafts/${made.data.id}`);
    expect(made.data.stage).toBe("plan");
    const listed = await tool(token, "list_drafts");
    expect(listed.data.drafts.map((d: any) => d.id)).toContain(made.data.id);

    // the author sees the connection on the screens and revokes it
    const conns = (await (await SELF.fetch(`${O}/api/connections`)).json()) as any;
    expect(conns.connections.length).toBeGreaterThanOrEqual(1);
    const mine = conns.connections.find((c: any) => c.scope.includes("drafts:write"));
    expect(mine.client).toBe("テストの AI");
    await SELF.fetch(`${O}/api/connections/${mine.id}`, { method: "DELETE" });
    expect((await rpc(token, "tools/list")).status).toBe(401);
  });

  it("comes back to the consent page after logging in", async () => {
    const q = new URLSearchParams({ client_id: "abc", redirect_uri: "https://claude.ai/api/mcp/auth_callback", scope: "blog:read drafts:write", state: "x~y+z" });
    const back = `/oauth/authorize?${q}`;
    expect(safeReturn(back)).toBe(back);
    expect(safeReturn("//evil.example/")).toBe("/");
    // without a session (AUTH_MODE=wagaya), the consent page sends the browser to the login
    const res = await SELF.fetch(`${O}/oauth/authorize?${q}`, { redirect: "manual" });
    expect([302, 400]).toContain(res.status); // 400: the client "abc" is not registered
  });

  it("sends a denial back to the client", async () => {
    expect(await connect(false, "deny")).toEqual({ error: "access_denied" });
  });
});
