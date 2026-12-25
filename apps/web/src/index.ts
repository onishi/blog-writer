// Blog Writer writing service (ROADMAP Phase 5): the artifact registry, the article library,
// drafts written in reviewed stages, and Wagaya ID login (/auth). The screens are static assets.

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { makeBrief } from "../../../packages/writing-engine/engine.ts";
import { authRoutes, requireUser, type User } from "./auth.ts";
import type { Env } from "./env.ts";
import * as drafts from "./drafts.ts";
import * as settings from "./settings.ts";
import * as hatena from "./hatena.ts";
import * as preferences from "./preferences.ts";
import * as sync from "./sync.ts";
import { type Kind, ParseError } from "./drafts.ts";
import { LLMError, provider } from "./llm.ts";
import { mcpHandler } from "./mcp.ts";
import { oauthRoutes, READ_SCOPE, SCOPES } from "./oauth.ts";
import * as registry from "./registry.ts";
import { RegistryError } from "./registry.ts";

type App = { Bindings: Env; Variables: { user: User } };

export const app = new Hono<App>();

app.onError((err, c) => {
  if (err instanceof RegistryError) return c.json({ error: err.message, details: err.details.slice(0, 20) }, err.status);
  if (err instanceof LLMError) return c.json({ error: err.message }, err.status);
  if (err instanceof ParseError) return c.json({ error: err.message }, 502);
  console.error(err);
  return c.json({ error: "internal error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));
app.route("/auth", authRoutes);
app.route("/oauth", oauthRoutes);

const api = new Hono<App>();
api.use("*", requireUser());
const actor = (c: { get: (k: "user") => User }) => c.get("user").email ?? c.get("user").sub;

api.get("/me", (c) => c.json(c.get("user")));

api.get("/settings", async (c) => c.json(await settings.get(c.env)));
api.put("/settings", async (c) => c.json(await settings.put(c.env, await c.req.json().catch(() => null))));

api.get("/artifacts", async (c) => c.json({ artifacts: await registry.list(c.env) }));

api.get("/artifacts/active", async (c) => {
  const row = await registry.active(c.env);
  return row ? c.json(row) : c.json({ error: "no active artifact" }, 404);
});

api.get("/artifacts/:id", async (c) => {
  const row = await registry.get(c.env, c.req.param("id"));
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json({ ...row, events: await registry.events(c.env, row.id) });
});

api.put("/artifacts/:id/files/*", async (c) => {
  const id = c.req.param("id");
  const path = decodeURIComponent(new URL(c.req.url).pathname.split(`/artifacts/${id}/files/`)[1] ?? "");
  await registry.upload(c.env, id, path, await c.req.arrayBuffer(), actor(c));
  return c.json({ id, path, stored: true });
});

api.post("/artifacts/:id/register", async (c) => c.json(await registry.register(c.env, c.req.param("id"), actor(c))));

api.post("/artifacts/:id/activate", async (c) => {
  const body = await c.req.json<{ note?: string }>().catch(() => ({}) as { note?: string });
  return c.json(await registry.activate(c.env, c.req.param("id"), actor(c), body.note ?? null));
});

api.post("/artifacts/rollback", async (c) => {
  const body = await c.req.json<{ note?: string }>().catch(() => ({}) as { note?: string });
  return c.json(await registry.rollback(c.env, actor(c), body.note ?? null));
});

interface PromptRequest {
  theme: string;
  key_points?: string[];
  purpose?: string;
  audience?: string;
  target_length?: number;
  use_profile?: boolean;
  mode?: number | null;
  pinned?: [string, string[]][];
  /** Pin the artifact version: a draft keeps the one it started with (ROADMAP 5-B). */
  artifact_id?: string;
}

// The prompt the writer would get, without calling an LLM (a preview until generation lands).
api.post("/prompt", async (c) => {
  const req = await c.req.json<PromptRequest>().catch(() => null);
  if (!req || typeof req.theme !== "string") return c.json({ error: "a JSON body with a theme is required" }, 400);
  const engine = await registry.engineFor(c.env, req.artifact_id);
  let p;
  try {
    const brief = makeBrief(req.theme, req.key_points ?? [], req.purpose, req.audience, req.target_length);
    p = engine.prompt(brief, { useProfile: req.use_profile ?? true, mode: req.mode ?? null, pinned: req.pinned ?? [] });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  return c.json({
    artifact_id: engine.artifactId,
    prompt_version: p.promptVersion,
    cluster: p.cluster,
    references: p.references.map((r) => ({ id: r.article.id, title: r.article.title, role: r.role, aspects: r.aspects })),
    system: p.system,
    user: p.user,
  });
});

// -- article library (5-E): the corpus of an artifact (the active one unless named) ------

const clusterOf = (engine: Awaited<ReturnType<typeof registry.engineFor>>, id: string) => {
  const c = engine.profile.clusters.find((x) => x.member_ids.includes(id));
  return c ? { index: c.index, name: c.name } : null;
};

api.get("/articles", async (c) => {
  const engine = await registry.engineFor(c.env, c.req.query("artifact_id") || undefined);
  const q = (c.req.query("q") ?? "").trim();
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 30, 1), 100);
  const rows = q
    ? engine.index.search(q, limit).map((h) => ({ article: h.article, score: Math.round(h.score * 1000) / 1000 }))
    : [...engine.corpus]
        .sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? ""))
        .slice(0, limit)
        .map((a) => ({ article: a, score: null }));
  return c.json({
    artifact_id: engine.artifactId,
    total: engine.corpus.length,
    articles: rows.map(({ article: a, score }) => ({
      id: a.id,
      title: a.title,
      published_at: a.published_at,
      chars: [...a.text].length,
      cluster: clusterOf(engine, a.id),
      score,
      snippet: [...a.text].slice(0, 120).join(""),
    })),
  });
});

api.get("/articles/:id", async (c) => {
  const engine = await registry.engineFor(c.env, c.req.query("artifact_id") || undefined);
  const a = engine.corpus.find((x) => x.id === c.req.param("id"));
  if (!a) return c.json({ error: "not found" }, 404);
  return c.json({ artifact_id: engine.artifactId, id: a.id, title: a.title, published_at: a.published_at, text: a.text, cluster: clusterOf(engine, a.id) });
});

api.get("/evaluation", async (c) => c.json({ artifacts: await registry.evaluations(c.env), ratings: await drafts.ratings(c.env) }));

api.get("/profile", async (c) => {
  const engine = await registry.engineFor(c.env, c.req.query("artifact_id") || undefined);
  const p = engine.profile;
  return c.json({
    artifact_id: engine.artifactId,
    profile_id: p.id,
    current_era: p.current_era,
    articles: engine.corpus.length,
    clusters: p.clusters.map((x) => ({ index: x.index, name: x.name, description: x.description, size: x.size })),
    eras: p.eras,
    preferences: p.preferences,
  });
});

// -- drafts (5-D, ADR 0012) ----------------------------------------------------------------

const body = async <T>(c: { req: { json: <U>() => Promise<U> } }): Promise<T> => {
  const b = await c.req.json<T>().catch(() => null);
  if (!b || typeof b !== "object") throw new RegistryError("a JSON object body is required", 400);
  return b;
};

// a write from the screen carries the draft's updated_at as it loaded it; refuse it if stale
api.use("/drafts/:id/*", async (c, next) => {
  const seen = c.req.header("If-Match");
  if (c.req.method !== "GET" && seen) await drafts.checkSeen(c.env, c.req.param("id")!, seen);
  await next();
});
api.post("/drafts/:id/complete", async (c) => c.json(await drafts.complete(c.env, c.req.param("id"), actor(c))));
api.post("/drafts/:id/title/suggest", async (c) =>
  c.json(await drafts.suggestTitles(c.env, provider(c.env), c.req.param("id"), (await c.req.json<{ instruction?: string }>().catch(() => ({}))) ?? {}, actor(c))),
);
api.put("/drafts/:id/title", async (c) => c.json(await drafts.setTitle(c.env, c.req.param("id"), await body(c), actor(c))));
api.get("/drafts/:id/feedback", async (c) => c.json(await drafts.feedback(c.env, c.req.param("id"))));
api.post("/drafts/:id/hatena", async (c) => c.json(await hatena.post(c.env, c.req.param("id"), actor(c))));
api.post("/drafts/:id/uncomplete", async (c) => c.json(await drafts.uncomplete(c.env, c.req.param("id"), actor(c))));
api.put("/drafts/:id/rating", async (c) => c.json(await drafts.setRating(c.env, c.req.param("id"), (await body<{ score?: unknown; note?: unknown }>(c)) ?? {}, actor(c))));
api.put("/drafts/:id/difficulty", async (c) => c.json(await drafts.setDifficulty(c.env, c.req.param("id"), (await body<{ difficulty?: unknown }>(c)) ?? {}, actor(c))));
api.put("/drafts/:id/learning", async (c) => c.json(await drafts.setLearning(c.env, c.req.param("id"), await body(c), actor(c))));
api.get("/metrics", async (c) => c.json(await drafts.metrics(c.env)));
api.get("/sync/feedback", async (c) => c.json(await sync.pull(c.env, Number(c.req.query("after") ?? 0), Number(c.req.query("limit") ?? sync.MAX_PULL))));
api.post("/sync/ack", async (c) => c.json(await sync.ack(c.env, (await body<{ cursor?: number }>(c)).cursor)));
api.get("/sync/status", async (c) => c.json(await sync.status(c.env)));
api.post("/sync/runs", async (c) => c.json(await sync.recordRun(c.env, await body(c)), 201));
api.get("/sync/runs", async (c) => c.json({ runs: await sync.runs(c.env) }));

// preferences decided on the screen, applied by the local side (Phase 7-C, ADR 0017)
api.put("/sync/preferences", async (c) => c.json(await preferences.push(c.env, await body(c))));
api.get("/sync/preference-decisions", async (c) => c.json(await preferences.pending(c.env)));
api.post("/sync/preference-decisions/ack", async (c) => c.json(await preferences.ack(c.env, await body(c))));
api.get("/preferences", async (c) => c.json(await preferences.list(c.env)));
api.post("/preferences/:id/decide", async (c) => c.json(await preferences.decide(c.env, c.req.param("id"), await body(c), actor(c))));
api.delete("/preferences/decisions/:id", async (c) => c.json(await preferences.cancel(c.env, c.req.param("id"))));
api.get("/drafts", async (c) => c.json({ drafts: await drafts.list(c.env) }));
api.post("/drafts", async (c) => c.json(await drafts.create(c.env, await body(c), actor(c)), 201));
api.get("/drafts/:id", async (c) => c.json(await drafts.view(c.env, c.req.param("id"))));
api.delete("/drafts/:id", async (c) => {
  await drafts.remove(c.env, c.req.param("id"));
  return c.json({ deleted: c.req.param("id") });
});
api.put("/drafts/:id/brief", async (c) => c.json(await drafts.updateBrief(c.env, c.req.param("id"), await body(c), actor(c))));
api.get("/drafts/:id/research", async (c) => c.json(await drafts.research(c.env, c.req.param("id"))));
api.post("/drafts/:id/versions/:vid/lock", async (c) =>
  c.json(await drafts.setLock(c.env, c.req.param("id"), c.req.param("vid"), (await body<{ block?: number; locked?: boolean }>(c)) ?? {}, actor(c))),
);
api.post("/drafts/:id/versions/:vid/revise", async (c) => {
  const b = await body<{ start?: number; end?: number; instruction?: string }>(c);
  return c.json(await drafts.revise(c.env, provider(c.env), c.req.param("id"), c.req.param("vid"), b ?? {}, actor(c)), 201);
});
api.post("/drafts/:id/versions/:vid/consistency", async (c) => {
  const b = await c.req.json<{ start?: number; end?: number }>().catch(() => ({}));
  return c.json(await drafts.consistency(c.env, provider(c.env), c.req.param("id"), c.req.param("vid"), b ?? {}, actor(c)));
});
api.get("/drafts/:id/versions/:vid/facts", async (c) => c.json(await drafts.facts(c.env, c.req.param("id"), c.req.param("vid"))));

api.post("/drafts/:id/:kind{plan|outline|body}/generate", async (c) => {
  const b = await c.req.json<{ note?: string; candidates?: number }>().catch(() => ({}));
  const r = await drafts.generate(c.env, provider(c.env), c.req.param("id"), c.req.param("kind") as Kind, b ?? {}, actor(c));
  return c.json(r, 201);
});
api.post("/drafts/:id/run", async (c) => c.json(await drafts.run(c.env, provider(c.env), c.req.param("id"), actor(c))));
api.post("/drafts/:id/versions/:vid/edit", async (c) => {
  const b = await body<{ content: unknown }>(c);
  return c.json(await drafts.edit(c.env, c.req.param("id"), c.req.param("vid"), b.content, actor(c)), 201);
});
api.post("/drafts/:id/versions/:vid/move", async (c) => {
  const b = await body<{ start?: number; end?: number; to?: number }>(c);
  return c.json(await drafts.move(c.env, c.req.param("id"), c.req.param("vid"), b ?? {}, actor(c)), 201);
});
api.post("/drafts/:id/versions/:vid/approve", async (c) => c.json(await drafts.approve(c.env, c.req.param("id"), c.req.param("vid"), actor(c))));
api.post("/drafts/:id/versions/:vid/undo", async (c) => c.json(await drafts.undo(c.env, c.req.param("id"), c.req.param("vid"), actor(c))));
api.post("/drafts/:id/versions/:vid/reject", async (c) => {
  const b = await c.req.json<{ note?: string }>().catch(() => ({}) as { note?: string });
  return c.json(await drafts.reject(c.env, c.req.param("id"), c.req.param("vid"), actor(c), b?.note ?? null));
});

// -- AI connections (Phase 9): the MCP grants the author approved, to see and revoke -------

const grantUser = (u: User) => (u.iss ? encodeURIComponent(`${u.iss}|${u.sub}`) : null);

api.get("/connections", async (c) => {
  const helpers = c.env.OAUTH_PROVIDER;
  const userId = grantUser(c.get("user"));
  if (!helpers || !userId) return c.json({ connections: [] });
  const { items } = await helpers.listUserGrants(userId);
  const out = await Promise.all(
    items.map(async (g) => {
      const client = await helpers.lookupClient(g.clientId);
      return { id: g.id, client: client?.clientName ?? g.clientId, client_uri: client?.clientUri ?? null, scope: g.scope, created_at: new Date(g.createdAt * 1000).toISOString() };
    }),
  );
  return c.json({ connections: out.sort((a, b) => b.created_at.localeCompare(a.created_at)) });
});

api.delete("/connections/:id", async (c) => {
  const helpers = c.env.OAUTH_PROVIDER;
  const userId = grantUser(c.get("user"));
  if (!helpers || !userId) return c.json({ error: "not found" }, 404);
  await helpers.revokeGrant(c.req.param("id"), userId);
  return c.json({ revoked: c.req.param("id") });
});

app.route("/api", api);

const providers = new Map<string, OAuthProvider<Env>>();

/**
 * The Worker: MCP clients get OAuth (/.well-known, /oauth/register, /oauth/token) and /mcp from
 * workers-oauth-provider; everything else goes to the app. The resource tokens are bound to is
 * this origin's /mcp, so there is one provider per origin (the site, or localhost in dev). ADR 0018.
 */
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler: { fetch: (req, env, ctx) => app.fetch(req, env, ctx) },
      authorizeEndpoint: "/oauth/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: SCOPES,
      requiredScopes: [READ_SCOPE],
      accessTokenTTL: 3600,
      refreshTokenTTL: 30 * 24 * 3600,
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Blog Writer" },
    });
    providers.set(origin, p);
  }
  return p;
}

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => providerFor(new URL(req.url).origin).fetch(req, env, ctx),
} satisfies ExportedHandler<Env>;
