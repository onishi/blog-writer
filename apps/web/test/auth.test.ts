import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDiscovery, transport } from "../src/auth.ts";
import { app } from "../src/index.ts";

const ISS = "https://id.example.test/api/auth";
const BASE = "https://writer.example.test";
const CLIENT = { id: "client-1", secret: "client-secret-1" };
const SESSION_SECRET = "s".repeat(40);
const SERVICE_TOKEN = "t".repeat(40);

const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const pair = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid: "k1", alg: "RS256", use: "sig" };

async function sign(claims: Record<string, unknown>) {
  const head = b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

/** A fake Wagaya ID: remembers the authorize request and answers the token exchange. */
const idp = { sub: "user-1", nonce: "", challenge: "", tamper: {} as Record<string, unknown> };
transport.fetch = async (url, init) => {
  const u = new URL(url);
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  if (u.href === `${ISS}/.well-known/openid-configuration`) {
    return json({
      issuer: ISS,
      authorization_endpoint: `${ISS}/oauth2/authorize`,
      token_endpoint: `${ISS}/oauth2/token`,
      userinfo_endpoint: `${ISS}/oauth2/userinfo`,
      jwks_uri: `${ISS}/jwks`,
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (u.href === `${ISS}/jwks`) return json({ keys: [jwk] });
  if (u.href === `${ISS}/oauth2/token`) {
    const auth = new Headers(init.headers).get("authorization") ?? "";
    // client_secret_basic: both parts form-urlencoded (RFC 6749 2.3.1)
    const [cid, csecret] = atob(auth.replace(/^Basic /, "")).split(":").map(decodeURIComponent);
    if (cid !== CLIENT.id || csecret !== CLIENT.secret) return json({ error: "invalid_client" }, 401);
    const form = new URLSearchParams(init.body as string);
    const verifier = form.get("code_verifier") ?? "";
    const digest = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    if (form.get("code") !== "good-code" || digest !== idp.challenge) return json({ error: "invalid_grant" }, 400);
    const now = Math.floor(Date.now() / 1000);
    const id_token = await sign({ iss: ISS, aud: CLIENT.id, sub: idp.sub, iat: now, exp: now + 300, nonce: idp.nonce, ...idp.tamper });
    return json({ access_token: "at-1", token_type: "Bearer", expires_in: 300, id_token });
  }
  if (u.href === `${ISS}/oauth2/userinfo`) return json({ sub: idp.sub, name: "書き手", email: "writer@example.test" });
  return new Response("not found", { status: 404 });
};

const E = {
  AUTH_MODE: "wagaya",
  WAGAYA_ISSUER: ISS,
  WAGAYA_CLIENT_ID: CLIENT.id,
  WAGAYA_CLIENT_SECRET: CLIENT.secret,
  SESSION_SECRET,
  ALLOWED_SUBS: "user-1",
  SERVICE_TOKEN,
};
const req = (path: string, init: RequestInit = {}, e: object = E) => app.request(`${BASE}${path}`, init, { ...env, ...e });
const cookies = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

/** Log in through the fake issuer; returns the session cookie header. */
async function login(returnTo = "/#/drafts") {
  const start = await req(`/auth/login?return=${encodeURIComponent(returnTo)}`);
  expect(start.status).toBe(302);
  const to = new URL(start.headers.get("Location")!);
  expect(to.origin + to.pathname).toBe(`${ISS}/oauth2/authorize`);
  expect(to.searchParams.get("code_challenge_method")).toBe("S256");
  expect(to.searchParams.get("redirect_uri")).toBe(`${BASE}/auth/callback`);
  idp.nonce = to.searchParams.get("nonce")!;
  idp.challenge = to.searchParams.get("code_challenge")!;
  const flow = cookies(start);
  expect(flow).toMatch(/^__Host-bw_flow=/);
  const back = await req(`/auth/callback?code=good-code&state=${to.searchParams.get("state")}&iss=${encodeURIComponent(ISS)}`, {
    headers: { Cookie: flow },
  });
  return { back, flow, state: to.searchParams.get("state")! };
}

beforeEach(async () => {
  await env.DB.batch(["sessions", "auth_flows"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  Object.assign(idp, { sub: "user-1", tamper: {} });
  resetDiscovery();
});

describe("Wagaya ID login", () => {
  it("signs in with code + PKCE, then the API knows the user", async () => {
    const { back } = await login();
    expect(back.status).toBe(303);
    expect(back.headers.get("Location")).toBe("/#/drafts");
    const set = back.headers.getSetCookie().find((c) => c.startsWith("__Host-bw_session="))!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/Secure/);
    expect(set).toMatch(/SameSite=Lax/);
    const me = await req("/api/me", { headers: { Cookie: cookies(back) } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ sub: "user-1", email: "writer@example.test", name: "書き手", iss: ISS });
  });

  it("uses a flow once, and only with its own state", async () => {
    const { flow, state } = await login();
    const again = await req(`/auth/callback?code=good-code&state=${state}`, { headers: { Cookie: flow } });
    expect(again.status).toBe(400);

    const start = await req("/auth/login");
    const to = new URL(start.headers.get("Location")!);
    idp.nonce = to.searchParams.get("nonce")!;
    idp.challenge = to.searchParams.get("code_challenge")!;
    const wrong = await req("/auth/callback?code=good-code&state=other", { headers: { Cookie: cookies(start) } });
    expect(wrong.status).toBe(400);
    expect(wrong.headers.getSetCookie().some((c) => c.startsWith("__Host-bw_session="))).toBe(false);
  });

  it.each([
    ["another audience", { aud: "other-client" }],
    ["another issuer", { iss: "https://evil.example.test/api/auth" }],
    ["an expired token", { exp: 1_000 }],
    ["another nonce", { nonce: "other" }],
  ])("refuses an ID token with %s", async (_, tamper) => {
    idp.tamper = tamper;
    expect((await login()).back.status).toBe(400);
  });

  it("lets in only the allowed accounts, and tells others their sub", async () => {
    idp.sub = "stranger-9";
    const { back } = await login();
    expect(back.status).toBe(403);
    expect(await back.text()).toContain("stranger-9");
    expect(back.headers.getSetCookie().some((c) => c.startsWith("__Host-bw_session="))).toBe(false);
  });

  it("refuses the API without a session, a forged cookie, or a cross-site write", async () => {
    expect((await req("/api/me")).status).toBe(401);
    expect((await req("/api/me", { headers: { Cookie: "__Host-bw_session=forged.sig" } })).status).toBe(401);
    const { back } = await login();
    const c = cookies(back);
    const cross = await req("/api/drafts", { method: "POST", headers: { Cookie: c, Origin: "https://evil.example.test" }, body: "{}" });
    expect(cross.status).toBe(403);
    // removed from the list later: refused at once
    expect((await req("/api/me", { headers: { Cookie: c } }, { ...E, ALLOWED_SUBS: "" })).status).toBe(403);
  });

  it("logs out: the session stops working", async () => {
    const { back } = await login();
    const c = cookies(back);
    const out = await req("/auth/logout", { method: "POST", headers: { Cookie: c } });
    expect(out.status).toBe(303);
    expect((await req("/api/me", { headers: { Cookie: c } })).status).toBe(401);
  });
});

describe("login on the API", () => {
  it("is refused until Wagaya ID is configured", async () => {
    expect((await req("/api/me", {}, { AUTH_MODE: "wagaya", WAGAYA_CLIENT_ID: "" })).status).toBe(503);
    expect((await req("/auth/login", {}, { AUTH_MODE: "wagaya", WAGAYA_CLIENT_ID: "" })).status).toBe(503);
  });

  it("takes the CLI's service token, and only that", async () => {
    const ok = await req("/api/me", { headers: { Authorization: `Bearer ${SERVICE_TOKEN}` } });
    expect(await ok.json()).toEqual({ sub: "service:cli", email: null });
    expect((await req("/api/me", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
    expect((await req("/api/me", { headers: { Authorization: `Bearer ${SERVICE_TOKEN}` } }, { ...E, SERVICE_TOKEN: "" })).status).toBe(401);
  });

  it("local mode works only for localhost", async () => {
    expect((await app.request("http://localhost/api/me", {}, { ...env, AUTH_MODE: "local" })).status).toBe(200);
    expect((await req("/api/me", {}, { AUTH_MODE: "local" })).status).toBe(403);
  });

  it("health needs no login", async () => {
    expect((await req("/health", {}, { AUTH_MODE: "wagaya" })).status).toBe(200);
  });
});
