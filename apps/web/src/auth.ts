// Login (SPEC §7.2: required even for one user). Cloudflare Access sits in front of the
// Worker and adds a signed token (Cf-Access-Jwt-Assertion) to each request it lets through;
// the Worker checks the token itself too, so a request that reaches it another way (the
// workers.dev address, a misconfigured route) is refused. ADR 0011.
//
// AUTH_MODE "local" turns the check off, for wrangler dev on this machine only: it applies
// only to requests addressed to localhost.

import type { MiddlewareHandler } from "hono";
import type { Env } from "./env.ts";

export interface User {
  email: string | null;
  sub: string;
}

export interface AccessConfig {
  teamDomain: string; // e.g. myteam.cloudflareaccess.com
  aud: string; // the Access application's audience tag
}

type Jwk = JsonWebKey & { kid?: string };
export type KeyLoader = (teamDomain: string) => Promise<Jwk[]>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CLOCK_SKEW_S = 60;

function b64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

const origin = (teamDomain: string) =>
  teamDomain.startsWith("https://") ? teamDomain.replace(/\/+$/, "") : `https://${teamDomain}`;

let cached: { team: string; keys: Jwk[]; at: number } | null = null;

export const fetchAccessKeys: KeyLoader = async (teamDomain) => {
  if (cached && cached.team === teamDomain && Date.now() - cached.at < 10 * 60_000) return cached.keys;
  const res = await fetch(`${origin(teamDomain)}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const keys = ((await res.json()) as { keys: Jwk[] }).keys;
  cached = { team: teamDomain, keys, at: Date.now() };
  return keys;
};

/** The user an Access token names, or an Error saying why it is not accepted. */
export async function verifyAccessJwt(
  token: string,
  cfg: AccessConfig,
  loadKeys: KeyLoader = fetchAccessKeys,
  now: number = Date.now() / 1000,
): Promise<User | Error> {
  const parts = token.split(".");
  if (parts.length !== 3) return new Error("malformed token");
  let header: { alg?: string; kid?: string };
  let claims: {
    aud?: string | string[];
    iss?: string;
    exp?: number;
    nbf?: number;
    email?: string;
    sub?: string;
    common_name?: string; // service tokens (the bw CLI) carry this instead of an email
  };
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  } catch {
    return new Error("malformed token");
  }
  if (header.alg !== "RS256") return new Error("unexpected algorithm");
  const jwk = (await loadKeys(cfg.teamDomain)).find((k) => k.kid === header.kid);
  if (!jwk) return new Error("unknown signing key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), signed))) {
    return new Error("bad signature");
  }
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(cfg.aud)) return new Error("token is for another application");
  if (claims.iss !== origin(cfg.teamDomain)) return new Error("token from another team");
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < now) return new Error("token expired");
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > now) return new Error("token not yet valid");
  return { email: claims.email ?? null, sub: claims.sub || claims.common_name || "" };
}

export function requireUser(loadKeys: KeyLoader = fetchAccessKeys): MiddlewareHandler<{ Bindings: Env; Variables: { user: User } }> {
  return async (c, next) => {
    const mode = c.env.AUTH_MODE || "access";
    if (mode === "local") {
      if (!LOCAL_HOSTS.has(new URL(c.req.url).hostname)) {
        return c.json({ error: "AUTH_MODE=local accepts requests to localhost only" }, 403);
      }
      c.set("user", { email: null, sub: "local" });
      return next();
    }
    if (mode !== "access") return c.json({ error: `unknown AUTH_MODE ${mode}` }, 500);
    if (!c.env.ACCESS_TEAM_DOMAIN || !c.env.ACCESS_AUD) {
      return c.json({ error: "login is not configured (ACCESS_TEAM_DOMAIN, ACCESS_AUD)" }, 503);
    }
    const token = c.req.header("Cf-Access-Jwt-Assertion");
    if (!token) return c.json({ error: "login required" }, 401);
    const user = await verifyAccessJwt(token, { teamDomain: c.env.ACCESS_TEAM_DOMAIN, aud: c.env.ACCESS_AUD }, loadKeys);
    if (user instanceof Error) return c.json({ error: `login rejected: ${user.message}` }, 403);
    c.set("user", user);
    return next();
  };
}
