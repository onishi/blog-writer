// Blog Writer writing service (ROADMAP Phase 5). API only so far: artifact registry and
// prompt preview. Screens (5-E) and LLM calls come next.

import { Hono } from "hono";
import { makeBrief } from "../../../packages/writing-engine/engine.ts";
import { requireUser, type User } from "./auth.ts";
import type { Env } from "./env.ts";
import * as registry from "./registry.ts";
import { RegistryError } from "./registry.ts";

type App = { Bindings: Env; Variables: { user: User } };

export const app = new Hono<App>();

app.onError((err, c) => {
  if (err instanceof RegistryError) return c.json({ error: err.message, details: err.details.slice(0, 20) }, err.status);
  console.error(err);
  return c.json({ error: "internal error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));

const api = new Hono<App>();
api.use("*", requireUser());
const actor = (c: { get: (k: "user") => User }) => c.get("user").email ?? c.get("user").sub;

api.get("/me", (c) => c.json(c.get("user")));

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

app.route("/api", api);

export default app;
