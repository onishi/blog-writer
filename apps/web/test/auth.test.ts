import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { verifyAccessJwt } from "../src/auth.ts";
import { app } from "../src/index.ts";

const TEAM = "example-team.cloudflareaccess.com";
const AUD = "aud-tag-123";

const b64url = (b: Uint8Array | string) =>
  btoa(typeof b === "string" ? b : String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function keypair(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid } };
}

async function sign(privateKey: CryptoKey, kid: string, claims: Record<string, unknown>) {
  const head = b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

const NOW = 1_800_000_000;
const good = { aud: [AUD], iss: `https://${TEAM}`, exp: NOW + 600, iat: NOW, email: "author@example.com", sub: "u1" };

describe("Access token", async () => {
  const k = await keypair("k1");
  const other = await keypair("k1");
  const keys = async () => [k.jwk];
  const cfg = { teamDomain: TEAM, aud: AUD };

  it("accepts a token signed by the team for this application", async () => {
    const user = await verifyAccessJwt(await sign(k.privateKey, "k1", good), cfg, keys, NOW);
    expect(user).toEqual({ email: "author@example.com", sub: "u1" });
  });

  it.each([
    ["another application", { ...good, aud: ["other"] }, "another application"],
    ["another team", { ...good, iss: "https://evil.cloudflareaccess.com" }, "another team"],
    ["expired", { ...good, exp: NOW - 3600 }, "expired"],
    ["not yet valid", { ...good, nbf: NOW + 3600 }, "not yet valid"],
  ])("rejects a token for %s", async (_, claims, message) => {
    const r = await verifyAccessJwt(await sign(k.privateKey, "k1", claims), cfg, keys, NOW);
    expect(r).toBeInstanceOf(Error);
    expect((r as Error).message).toContain(message);
  });

  it("rejects a token signed with another key, or an unknown key id, or garbage", async () => {
    expect(await verifyAccessJwt(await sign(other.privateKey, "k1", good), cfg, keys, NOW)).toBeInstanceOf(Error);
    expect(await verifyAccessJwt(await sign(k.privateKey, "k2", good), cfg, keys, NOW)).toBeInstanceOf(Error);
    expect(await verifyAccessJwt("a.b", cfg, keys, NOW)).toBeInstanceOf(Error);
    const none = `${b64url(JSON.stringify({ alg: "none", kid: "k1" }))}.${b64url(JSON.stringify(good))}.`;
    expect(await verifyAccessJwt(none, cfg, keys, NOW)).toBeInstanceOf(Error);
  });
});

describe("login on the API", () => {
  const req = (url: string, e: object, headers: Record<string, string> = {}) =>
    app.request(url, { headers }, { ...env, ...e });

  it("is refused until Access is configured", async () => {
    const res = await req("https://writer.example.com/api/me", { AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" });
    expect(res.status).toBe(503);
  });

  it("needs a token when Access is configured", async () => {
    const e = { AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    expect((await req("https://writer.example.com/api/me", e)).status).toBe(401);
  });

  it("local mode works only for localhost", async () => {
    expect((await req("http://localhost/api/me", { AUTH_MODE: "local" })).status).toBe(200);
    expect((await req("https://writer.example.com/api/me", { AUTH_MODE: "local" })).status).toBe(403);
  });

  it("health needs no login", async () => {
    expect((await req("https://writer.example.com/health", { AUTH_MODE: "access" })).status).toBe(200);
  });
});
