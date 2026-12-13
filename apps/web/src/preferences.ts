// Deciding preferences on the screen (Phase 7-C, ADR 0017). The local side pushes its
// candidates (`PUT /api/sync/preferences`), the author decides here, and the local side pulls
// the decisions (`GET /api/sync/preference-decisions`), applies them to the learning database
// and reports each result (`POST /api/sync/preference-decisions/ack`).

import type { Env } from "./env.ts";
import { ulid } from "./drafts.ts";
import * as registry from "./registry.ts";
import { RegistryError } from "./registry.ts";

const now = () => new Date().toISOString();
const STATUSES = ["pending", "approved", "rejected", "disabled"] as const;
export const ACTIONS = ["approve", "reject", "disable", "enable", "edit", "scope"] as const;
type Action = (typeof ACTIONS)[number];
const MAX_TEXT = 500;
const MAX_CANDIDATES = 2000;

interface Candidate {
  id: string;
  kind: string;
  text: string;
  status: (typeof STATUSES)[number];
  mode: number | null;
  era: string | null;
  detail: unknown;
  created_at: string;
}

const isStr = (x: unknown, max = MAX_TEXT): x is string => typeof x === "string" && x.length > 0 && x.length <= max;

function checkCandidate(c: any, i: number): Candidate {
  const bad = (why: string) => new RegistryError(`candidates[${i}]: ${why}`, 400);
  if (!c || typeof c !== "object") throw bad("not an object");
  if (!isStr(c.id, 64) || !/^pref_[0-9A-Za-z]+$/.test(c.id)) throw bad("id must be pref_…");
  if (!isStr(c.kind, 32)) throw bad("kind");
  if (!isStr(c.text, 2000)) throw bad("text");
  if (!STATUSES.includes(c.status)) throw bad("status");
  if (c.mode !== null && c.mode !== undefined && !(Number.isInteger(c.mode) && c.mode >= 0)) throw bad("mode");
  if (c.era !== null && c.era !== undefined && !isStr(c.era, 32)) throw bad("era");
  if (!isStr(c.created_at, 40)) throw bad("created_at");
  if (!c.detail || typeof c.detail !== "object") throw bad("detail");
  return { id: c.id, kind: c.kind, text: c.text, status: c.status, mode: c.mode ?? null, era: c.era ?? null, detail: c.detail, created_at: c.created_at };
}

/** Replace the candidates with the local side's. */
export async function push(env: Env, body: unknown) {
  const list = (body as { candidates?: unknown })?.candidates;
  if (!Array.isArray(list) || list.length > MAX_CANDIDATES) throw new RegistryError(`candidates must be a list of at most ${MAX_CANDIDATES}`, 400);
  const cs = list.map(checkCandidate);
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM preference_candidates"),
    ...cs.map((c) =>
      env.DB.prepare(
        "INSERT INTO preference_candidates (id, kind, text, status, mode, era, detail, created_at, pushed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(c.id, c.kind, c.text, c.status, c.mode, c.era, JSON.stringify(c.detail), c.created_at, t),
    ),
  ]);
  return { candidates: cs.length, pushed_at: t };
}

/** The candidates with their decisions not yet applied, and the latest failed ones. */
export async function list(env: Env) {
  const cs = await env.DB.prepare("SELECT * FROM preference_candidates ORDER BY status = 'pending' DESC, created_at, id").all<Record<string, any>>();
  const ds = await env.DB.prepare(
    "SELECT id, preference_id, action, text, mode, era, replace, actor, created_at, applied_at, result FROM preference_decisions WHERE applied_at IS NULL OR result != 'ok' ORDER BY seq",
  ).all<Record<string, any>>();
  const pushed = await env.DB.prepare("SELECT MAX(pushed_at) AS t FROM preference_candidates").first<{ t: string | null }>();
  const by = new Map<string, Record<string, any>[]>();
  for (const d of ds.results) by.set(d.preference_id, [...(by.get(d.preference_id) ?? []), d]);
  return {
    pushed_at: pushed?.t ?? null,
    candidates: cs.results.map((c) => ({
      ...c,
      detail: JSON.parse(c.detail),
      decisions: by.get(c.id) ?? [],
    })),
  };
}

/** The author's decision on one candidate, for the local side to apply. */
export async function decide(env: Env, pid: string, body: any, actor: string | null) {
  const c = await env.DB.prepare("SELECT id, status FROM preference_candidates WHERE id = ?").bind(pid).first<{ id: string; status: string }>();
  if (!c) throw new RegistryError(`no preference ${pid}`, 404);
  const action = body?.action as Action;
  if (!ACTIONS.includes(action)) throw new RegistryError(`action must be one of ${ACTIONS.join(", ")}`, 400);
  let text: string | null = null;
  if (action === "approve" || action === "edit") {
    text = typeof body.text === "string" && body.text.trim() ? body.text.trim() : null;
    if (text && text.length > MAX_TEXT) throw new RegistryError(`text is at most ${MAX_TEXT} characters`, 400);
    if (action === "edit" && !text) throw new RegistryError("edit needs the new text", 400);
  }
  let mode: number | null = null;
  let era: string | null = null;
  if (action === "scope") {
    mode = body.mode ?? null;
    era = body.era ?? null;
    const prof = (await registry.engineFor(env)).profile;
    if (mode !== null && !prof.clusters.some((x) => x.index === mode)) throw new RegistryError(`no writing mode ${mode}`, 400);
    if (era !== null && !prof.eras.includes(era)) throw new RegistryError(`no era ${era}`, 400);
  }
  await env.DB.prepare(
    "INSERT INTO preference_decisions (id, preference_id, action, text, mode, era, replace, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(ulid("pd"), pid, action, text, mode, era, (action === "approve" || action === "enable") && body.replace === true ? 1 : 0, actor, now())
    .run();
  return list(env);
}

/** Take back a decision the local side has not applied yet (or clear a failed one). */
export async function cancel(env: Env, did: string) {
  const r = await env.DB.prepare("DELETE FROM preference_decisions WHERE id = ? AND (applied_at IS NULL OR result != 'ok')").bind(did).run();
  if (!r.meta.changes) throw new RegistryError("no such decision waiting", 404);
  return list(env);
}

/** Decisions the local side has not applied, oldest first. */
export async function pending(env: Env) {
  const ds = await env.DB.prepare("SELECT id, preference_id, action, text, mode, era, replace, actor, created_at FROM preference_decisions WHERE applied_at IS NULL ORDER BY seq").all();
  return { decisions: ds.results };
}

/** The local side applied these: result "ok" or why it could not. */
export async function ack(env: Env, body: unknown) {
  const rs = (body as { results?: unknown })?.results;
  if (!Array.isArray(rs)) throw new RegistryError("results must be a list", 400);
  const t = now();
  const stmts = rs.map((r: any, i) => {
    if (!isStr(r?.id, 64) || !isStr(r?.result, 1000)) throw new RegistryError(`results[${i}] needs id and result`, 400);
    return env.DB.prepare("UPDATE preference_decisions SET applied_at = ?, result = ? WHERE id = ? AND applied_at IS NULL").bind(t, r.result, r.id);
  });
  if (stmts.length) await env.DB.batch(stmts);
  return { acked: stmts.length };
}
