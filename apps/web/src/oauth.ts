// The OAuth gateway for MCP clients (Phase 9, ADR 0018). This Worker is the authorization server
// for its own MCP endpoint (/mcp): workers-oauth-provider handles client registration, the token
// endpoint and token checks; this file is the authorize step.
//
// Upstream login is the site's own Wagaya ID login (/auth/login, ADR 0014): the consent page
// needs the same session and the same ALLOWED_SUBS as the screens, so no second OIDC client or
// callback is registered. The Wagaya ID tokens never reach an MCP client: it gets only tokens
// this gateway issues, bound to /mcp and to the scopes the author approved here.

import { type Context, Hono } from "hono";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { allowed, sessionUser, type User } from "./auth.ts";
import type { Env } from "./env.ts";

/** Read the article library, the writing style and the drafts. Every token has it. */
export const READ_SCOPE = "blog:read";
/** Create drafts, save edits, approve or reject versions. Only when the author ticks it. */
export const WRITE_SCOPE = "drafts:write";
/** Have the service's model generate and revise drafts (costs money). Only when ticked; implies write. */
export const GENERATE_SCOPE = "drafts:generate";
export const SCOPES = [READ_SCOPE, WRITE_SCOPE, GENERATE_SCOPE];

export interface McpProps {
  iss: string;
  sub: string;
  name: string | null;
}

/** Generations an AI connection may start in 24 hours (all connections together). */
export const MCP_DAILY_GENERATIONS = 30;

type Ctx = { Bindings: Env; Variables: { user: User } };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers?: Headers) {
  const html =
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>` +
    `<style>body{font-family:system-ui,sans-serif;max-width:36em;margin:4em auto;padding:0 1em;line-height:1.7;color:#16181d}` +
    `h1{font-size:1.4em}.box{border:1px solid #e4e6eb;border-radius:12px;padding:1em 1.2em;margin:1em 0}` +
    `.warn{color:#9a5b00;background:#fff6e5;padding:.6em .8em;border-radius:8px}.muted{color:#6e7380;font-size:.9em}` +
    `button{font:inherit;padding:.5em 1.2em;border-radius:8px;border:1px solid #d3d7df;background:#fff;cursor:pointer}` +
    `button.primary{background:#2456c8;border-color:#2456c8;color:#fff}.row{display:flex;gap:.6em;margin-top:1em}label{display:block;margin:.4em 0}</style>` +
    `</head><body>${body}</body></html>`;
  const h = new Headers(headers);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Cache-Control", "no-store");
  return new Response(html, { status, headers: h });
}

const failure = (message: string, status = 400) =>
  page("接続できませんでした", `<h1>接続できませんでした</h1><p>${esc(message)}</p><p class="muted">AI クライアントから接続をやり直してください。</p>`, status);

/** The signed-in author, as on the screens; AUTH_MODE=local stands for wrangler dev on localhost. */
async function author(c: Context<Ctx>): Promise<{ iss: string; user: User } | "login" | "forbidden" | "misconfigured"> {
  const mode = c.env.AUTH_MODE || "wagaya";
  if (mode === "local") {
    return LOCAL_HOSTS.has(new URL(c.req.url).hostname) ? { iss: "local", user: { sub: "local", email: null, name: "local" } } : "forbidden";
  }
  if (mode !== "wagaya") return "misconfigured";
  const s = await sessionUser(c);
  if (!s) return "login";
  return allowed(c.env, s.iss, s.user.sub) ? s : "forbidden";
}

export const oauthRoutes = new Hono<Ctx>();

oauthRoutes.get("/authorize", async (c) => {
  const helpers = c.env.OAUTH_PROVIDER!;
  let req: AuthRequest;
  try {
    req = await helpers.parseAuthRequest(c.req.raw);
  } catch (e) {
    return failure(`認可リクエストが正しくありません（${(e as Error).message.slice(0, 120)}）。`);
  }
  const who = await author(c);
  if (who === "login") {
    const back = `/oauth/authorize${new URL(c.req.url).search}`;
    return c.redirect(`/auth/login?return=${encodeURIComponent(back)}`, 302);
  }
  if (who === "forbidden") return failure("このアカウントでは Blog Writer を使えません。", 403);
  if (who === "misconfigured") return failure("ログインの設定がありません。", 500);

  const d = await helpers.describeConsent(req);
  const { handle, headers } = await helpers.beginConsent(req);
  const wantsWrite = req.scope.includes(WRITE_SCOPE) || req.scope.includes(GENERATE_SCOPE);
  const wantsGenerate = req.scope.includes(GENERATE_SCOPE);
  const client = d.clientDomain ? `${esc(d.clientName)}（${esc(d.clientDomain)}）` : `${esc(d.clientName)}`;
  const body = `
    <h1>Blog Writer に接続</h1>
    <div class="box">
      <p><b>${client}</b> が、あなたの Blog Writer に接続しようとしています。</p>
      <p class="muted">接続後の送り先：${esc(d.redirectHost)}${d.clientDomain ? "" : "（アプリ名は接続元の自己申告です）"}</p>
      ${d.redirectIsLoopback ? `<p class="warn">接続先はこのコンピューター上のアプリです。心当たりがなければ拒否してください。</p>` : ""}
    </div>
    <p>許可すると、AI から次のことができます。</p>
    <form method="post">
      <input type="hidden" name="handle" value="${esc(handle)}">
      <label><input type="checkbox" checked disabled> 過去記事・文体プロファイル・下書きの一覧を読む</label>
      <label><input type="checkbox" name="write" value="1"${wantsWrite ? " checked" : ""}> 下書きを作る・直した版を保存する・版を承認／却下する</label>
      <label><input type="checkbox" name="generate" value="1"${wantsGenerate ? " checked" : ""}> サービスの AI で企画・構成・本文を生成し、部分修正する（AI の利用料がかかります。1 日 ${MCP_DAILY_GENERATIONS} 回まで。上の許可も付きます）</label>
      <p class="muted">完成にする・削除する・タイトルを決める・評価するのは、画面だけで行えます。</p>
      <p class="muted">ログイン中：${esc(who.user.name ?? who.user.email ?? who.user.sub)}。接続はあとから取り消せます（設定の「AI との接続」）。</p>
      <div class="row">
        <button class="primary" name="decision" value="allow">許可する</button>
        <button name="decision" value="deny">拒否する</button>
      </div>
    </form>
    <script>document.querySelector("form").addEventListener("submit",()=>setTimeout(()=>document.querySelectorAll("button").forEach(b=>b.disabled=true)))</script>`;
  return page("Blog Writer に接続", body, 200, headers);
});

oauthRoutes.post("/authorize", async (c) => {
  const helpers = c.env.OAUTH_PROVIDER!;
  const origin = c.req.header("Origin");
  if (origin && origin !== new URL(c.req.url).origin) return failure("別のサイトからの送信は受け付けません。", 403);
  const who = await author(c);
  if (typeof who === "string") return failure("ログインし直してから、AI クライアントで接続をやり直してください。", 401);
  const form = await c.req.formData();
  const handle = String(form.get("handle") ?? "");
  try {
    if (form.get("decision") !== "allow") {
      const denied = await helpers.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const scope =
      form.get("generate") === "1" ? [READ_SCOPE, WRITE_SCOPE, GENERATE_SCOPE] : form.get("write") === "1" ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
    const approved = await helpers.approveConsent(c.req.raw, handle, { scope });
    const props: McpProps = { iss: who.iss, sub: who.user.sub, name: who.user.name ?? null };
    const { redirectTo } = await helpers.completeAuthorization({
      request: approved.request,
      // the token keys use ":" as a separator
      userId: encodeURIComponent(`${who.iss}|${who.user.sub}`),
      metadata: { iss: who.iss, approved_at: new Date().toISOString() },
      scope,
      props,
    });
    const h = new Headers(approved.headers);
    h.set("Location", redirectTo);
    h.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers: h });
  } catch (e) {
    console.warn("consent rejected", (e as Error).message.slice(0, 200));
    return failure("この画面の有効期限（10 分）が切れたか、すでに送信されています。");
  }
});

/** Whether the props of a token still belong to someone allowed in (ALLOWED_SUBS can change). */
export function stillAllowed(env: Env, p: McpProps | undefined): boolean {
  if (!p) return false;
  if (p.iss === "local") return (env.AUTH_MODE || "wagaya") === "local";
  return allowed(env, p.iss, p.sub);
}
