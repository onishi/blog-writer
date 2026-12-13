// Login (SPEC §7.2: required even for one user), with Wagaya ID over OpenID Connect. ADR 0014.
//
// Browsers sign in at /auth/login: Authorization Code with PKCE S256, state and nonce, the
// code exchanged with client_secret_basic, and the ID token checked (signature, issuer,
// audience, expiry, nonce) by openid-client. The flow's secrets and the session live in D1
// (Workers run in many isolates); the cookies only carry signed random ids, host-only,
// Secure, HttpOnly, SameSite=Lax. Only the (iss, sub) pairs in ALLOWED_SUBS get in: a person
// who is not on the list is told their sub, to add it.
//
// The bw CLI (artifact deploy) sends `Authorization: Bearer <SERVICE_TOKEN>` instead.
//
// AUTH_MODE "local" turns login off, for wrangler dev on this machine only: it applies only
// to requests addressed to localhost.

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import * as oidc from "openid-client";
import type { Env } from "./env.ts";

export interface User {
  email: string | null;
  sub: string;
  /** the issuer of a login session ("local" in AUTH_MODE=local; absent for the service token) */
  iss?: string;
  name?: string | null;
}

type Ctx = { Bindings: Env; Variables: { user: User } };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const FLOW_TTL_S = 600;
const SESSION_TTL_S = 30 * 24 * 3600;
export const DEFAULT_ISSUER = "https://auth.wagaya.org/api/auth";

const isLocal = (url: string) => LOCAL_HOSTS.has(new URL(url).hostname);
const cookieOpts = (url: string) => {
  const secure = new URL(url).protocol === "https:";
  return { path: "/", httpOnly: true, sameSite: "Lax" as const, secure };
};
const names = (url: string) => {
  const p = new URL(url).protocol === "https:" ? "__Host-" : "";
  return { flow: `${p}bw_flow`, session: `${p}bw_session` };
};

/** (iss, sub) pairs allowed in: "sub" (for the configured issuer) or "iss|sub", comma separated. */
export function allowed(env: Env, iss: string, sub: string): boolean {
  const list = (env.ALLOWED_SUBS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.some((e) => (e.includes("|") ? e === `${iss}|${sub}` : iss === issuer(env) && e === sub));
}

export const issuer = (env: Env) => env.WAGAYA_ISSUER || DEFAULT_ISSUER;

export function loginConfigured(env: Env): boolean {
  return Boolean(env.WAGAYA_CLIENT_ID && env.WAGAYA_CLIENT_SECRET && env.SESSION_SECRET && env.SESSION_SECRET.length >= 32);
}

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison through hashes (the lengths may differ). */
async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = [await sha256(a), await sha256(b)];
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// -- discovery (cached per isolate) --------------------------------------------------------

/** Tests replace the transport to talk to a fake issuer. */
export const transport: { fetch?: oidc.CustomFetch } = {};
let discovered: { key: string; config: oidc.Configuration } | null = null;

async function configuration(env: Env): Promise<oidc.Configuration> {
  const key = `${issuer(env)} ${env.WAGAYA_CLIENT_ID}`;
  if (discovered?.key === key) return discovered.config;
  const url = new URL(issuer(env));
  const config = await oidc.discovery(url, env.WAGAYA_CLIENT_ID!, undefined, oidc.ClientSecretBasic(env.WAGAYA_CLIENT_SECRET!), {
    execute: url.protocol === "http:" ? [oidc.allowInsecureRequests] : [],
    ...(transport.fetch && { [oidc.customFetch]: transport.fetch }),
  });
  if (transport.fetch) config[oidc.customFetch] = transport.fetch;
  discovered = { key, config };
  return config;
}

export function resetDiscovery() {
  discovered = null;
}

// -- the session -----------------------------------------------------------------------------

export async function sessionUser(c: Context<Ctx>): Promise<{ iss: string; user: User } | null> {
  if (!c.env.SESSION_SECRET) return null;
  const id = await getSignedCookie(c, c.env.SESSION_SECRET, names(c.req.url).session);
  if (!id) return null;
  const row = await c.env.DB.prepare("SELECT * FROM sessions WHERE id = ? AND expires_at > ?")
    .bind(await sha256(id), new Date().toISOString())
    .first<{ iss: string; sub: string; email: string | null; name: string | null }>();
  return row ? { iss: row.iss, user: { sub: row.sub, email: row.email, name: row.name } } : null;
}

export function requireUser(): MiddlewareHandler<Ctx> {
  return async (c, next) => {
    const mode = c.env.AUTH_MODE || "wagaya";
    if (mode === "local") {
      if (!isLocal(c.req.url)) return c.json({ error: "AUTH_MODE=local accepts requests to localhost only" }, 403);
      c.set("user", { email: null, sub: "local", iss: "local" });
      return next();
    }
    if (mode !== "wagaya") return c.json({ error: `unknown AUTH_MODE ${mode}` }, 500);

    const bearer = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (bearer) {
      if (c.env.SERVICE_TOKEN && c.env.SERVICE_TOKEN.length >= 32 && (await same(bearer, c.env.SERVICE_TOKEN))) {
        c.set("user", { email: null, sub: "service:cli" });
        return next();
      }
      return c.json({ error: "bad service token" }, 401);
    }
    if (!loginConfigured(c.env)) return c.json({ error: "login is not configured" }, 503);
    // a cookie session: refuse cross-site writes (SameSite=Lax already keeps the cookie off them)
    if (!["GET", "HEAD"].includes(c.req.method)) {
      const origin = c.req.header("Origin");
      if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "cross-site request" }, 403);
    }
    const s = await sessionUser(c);
    if (!s) return c.json({ error: "login required", login: "/auth/login" }, 401);
    if (!allowed(c.env, s.iss, s.user.sub)) return c.json({ error: "this account is not allowed" }, 403);
    c.set("user", { ...s.user, iss: s.iss });
    return next();
  };
}

// -- /auth: login, callback, logout ----------------------------------------------------------

const page = (title: string, body: string) =>
  `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>` +
  `<style>body{font-family:system-ui,sans-serif;max-width:40em;margin:4em auto;padding:0 1em;line-height:1.7}code{background:#eee;padding:2px 4px}</style>` +
  `</head><body><h1>${title}</h1>${body}<p><a href="/">Blog Writer に戻る</a></p></body></html>`;
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
// a path on this site (the MCP consent page comes back with its encoded query: + and ~ too)
export const safeReturn = (r: string | undefined) => (r && /^\/(?!\/)[\w\-./#?=&%+~]*$/.test(r) ? r : "/");

export const authRoutes = new Hono<Ctx>();

authRoutes.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
});

authRoutes.get("/login", async (c) => {
  if (!loginConfigured(c.env)) return c.html(page("ログインの準備ができていません", "<p>Wagaya ID のクライアント設定がまだありません。</p>"), 503);
  const config = await configuration(c.env);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const id = crypto.randomUUID();
  const callback = new URL("/auth/callback", c.req.url).href;
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM auth_flows WHERE expires_at < ?").bind(new Date(now).toISOString()),
    c.env.DB.prepare("INSERT INTO auth_flows (id, verifier, state, nonce, return_to, expires_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
      await sha256(id),
      verifier,
      state,
      nonce,
      safeReturn(c.req.query("return")),
      new Date(now + FLOW_TTL_S * 1000).toISOString(),
    ),
  ]);
  await setSignedCookie(c, names(c.req.url).flow, id, c.env.SESSION_SECRET!, { ...cookieOpts(c.req.url), maxAge: FLOW_TTL_S });
  const to = oidc.buildAuthorizationUrl(config, {
    redirect_uri: callback,
    scope: "openid profile email",
    state,
    nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
  return c.redirect(to.href);
});

authRoutes.get("/callback", async (c) => {
  if (!loginConfigured(c.env)) return c.html(page("ログインの準備ができていません", ""), 503);
  const n = names(c.req.url);
  const id = await getSignedCookie(c, c.env.SESSION_SECRET!, n.flow);
  deleteCookie(c, n.flow, cookieOpts(c.req.url));
  const key = id ? await sha256(id) : null;
  const flow = key
    ? await c.env.DB.prepare("SELECT * FROM auth_flows WHERE id = ? AND expires_at > ?").bind(key, new Date().toISOString()).first<{
        verifier: string;
        state: string;
        nonce: string;
        return_to: string;
      }>()
    : null;
  if (key) await c.env.DB.prepare("DELETE FROM auth_flows WHERE id = ?").bind(key).run(); // one use only
  if (!flow) return c.html(page("ログインをやり直してください", '<p><a href="/auth/login">もう一度ログインする</a></p>'), 400);

  let claims: oidc.IDToken;
  let profile: { name?: string; email?: string } = {};
  try {
    const config = await configuration(c.env);
    const current = new URL("/auth/callback", c.req.url);
    current.search = new URL(c.req.url).search;
    const tokens = await oidc.authorizationCodeGrant(config, current, {
      pkceCodeVerifier: flow.verifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    });
    claims = tokens.claims()!;
    profile = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub).catch(() => ({}));
  } catch (e) {
    console.error("login failed", (e as Error).message);
    return c.html(page("ログインできませんでした", '<p><a href="/auth/login">もう一度ログインする</a></p>'), 400);
  }
  if (!allowed(c.env, claims.iss, claims.sub)) {
    return c.html(
      page(
        "このアカウントでは使えません",
        `<p>Wagaya ID でのログインはできましたが、このアカウントは Blog Writer の利用者に登録されていません。</p>` +
          `<p>管理者は、次の値を <code>ALLOWED_SUBS</code> に加えてください。</p><p><code>${esc(claims.sub)}</code></p>`,
      ),
      403,
    );
  }
  const sid = crypto.randomUUID() + crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(new Date(now).toISOString()),
    c.env.DB.prepare("INSERT INTO sessions (id, iss, sub, email, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
      await sha256(sid),
      claims.iss,
      claims.sub,
      profile.email ?? (claims.email as string | undefined) ?? null,
      profile.name ?? (claims.name as string | undefined) ?? null,
      new Date(now).toISOString(),
      new Date(now + SESSION_TTL_S * 1000).toISOString(),
    ),
  ]);
  await setSignedCookie(c, n.session, sid, c.env.SESSION_SECRET!, { ...cookieOpts(c.req.url), maxAge: SESSION_TTL_S });
  return c.redirect(flow.return_to, 303);
});

authRoutes.post("/logout", async (c) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== new URL(c.req.url).origin) return c.text("cross-site request", 403);
  const n = names(c.req.url);
  const id = c.env.SESSION_SECRET ? await getSignedCookie(c, c.env.SESSION_SECRET, n.session) : null;
  if (id) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256(id)).run();
  deleteCookie(c, n.session, cookieOpts(c.req.url));
  return c.redirect("/", 303);
});
