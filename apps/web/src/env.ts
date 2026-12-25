import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  /** grants, clients and tokens of the MCP OAuth gateway (workers-oauth-provider) */
  OAUTH_KV: KVNamespace;
  /** injected by workers-oauth-provider on every request it passes on */
  OAUTH_PROVIDER?: OAuthHelpers;
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  /** "wagaya" (default): Wagaya ID login; "local": no login, localhost only (wrangler dev). */
  AUTH_MODE: string;
  /** Wagaya ID (OpenID Connect). The client id is public; the secrets are `wrangler secret put`. */
  WAGAYA_ISSUER?: string;
  WAGAYA_CLIENT_ID?: string;
  WAGAYA_CLIENT_SECRET?: string;
  /** signs the login cookies; at least 32 random characters (a secret) */
  SESSION_SECRET?: string;
  /** who may sign in: Wagaya ID subs, comma separated ("iss|sub" for another issuer) (a secret) */
  ALLOWED_SUBS?: string;
  /** the bw CLI's bearer token for deploying artifacts; at least 32 characters (a secret) */
  SERVICE_TOKEN?: string;
  /** "gemini" (default) or "fake" (tests, trying it locally) */
  LLM_PROVIDER?: string;
  GEMINI_MODEL?: string;
  /** a secret (`wrangler secret put GEMINI_API_KEY`), never a var */
  GEMINI_API_KEY?: string;
  /** はてなブログへの下書き投稿 (ADR 0023): the Hatena ID, the blog ID (e.g. example.hatenablog.com)
   * and the AtomPub API key from the blog's 詳細設定. Secrets, all three; absent: no button. */
  HATENA_ID?: string;
  HATENA_BLOG_ID?: string;
  HATENA_API_KEY?: string;
}
