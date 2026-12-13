// The feedback log for the local side (Phase 7-A, ADR 0017): pull rows after a cursor, then
// acknowledge the cursor once they are stored. Pulling twice returns the same rows; the local
// side keeps them by id, so a retried pull never duplicates.

import type { Env } from "./env.ts";
import { RegistryError } from "./registry.ts";

const now = () => new Date().toISOString();
export const SYNC_NAME = "local";
export const MAX_PULL = 100;

export async function pull(env: Env, after: number, limit: number) {
  if (!Number.isInteger(after) || after < 0) throw new RegistryError("after must be a cursor (0 or more)", 400);
  const n = Math.min(Math.max(1, Number.isInteger(limit) ? limit : MAX_PULL), MAX_PULL);
  const rows = await env.DB.prepare("SELECT seq, id, draft_id, type, payload, created_at FROM feedback_log WHERE seq > ? ORDER BY seq LIMIT ?")
    .bind(after, n + 1)
    .all<{ seq: number; id: string; draft_id: string; type: string; payload: string | null; created_at: string }>();
  const events = rows.results.slice(0, n).map((r) => ({ ...r, payload: r.payload ? JSON.parse(r.payload) : null }));
  await env.DB.prepare(
    "INSERT INTO sync_state (name, cursor, pulled_at) VALUES (?, 0, ?) ON CONFLICT (name) DO UPDATE SET pulled_at = excluded.pulled_at",
  )
    .bind(SYNC_NAME, now())
    .run();
  return { events, cursor: events.length ? events[events.length - 1].seq : after, more: rows.results.length > n };
}

/** The local side stored everything up to `cursor`. */
export async function ack(env: Env, cursor: unknown) {
  const c = Number(cursor);
  if (!Number.isInteger(c) || c < 0) throw new RegistryError("cursor must be 0 or more", 400);
  const max = await env.DB.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM feedback_log").first<{ m: number }>();
  if (c > (max?.m ?? 0)) throw new RegistryError("cursor is past the end of the log", 400);
  await env.DB.prepare(
    "INSERT INTO sync_state (name, cursor, acked_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET cursor = MAX(sync_state.cursor, excluded.cursor), acked_at = excluded.acked_at",
  )
    .bind(SYNC_NAME, c, now())
    .run();
  return status(env);
}

export async function status(env: Env) {
  const s = await env.DB.prepare("SELECT cursor, pulled_at, acked_at FROM sync_state WHERE name = ?")
    .bind(SYNC_NAME)
    .first<{ cursor: number; pulled_at: string | null; acked_at: string | null }>();
  const cursor = s?.cursor ?? 0;
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback_log WHERE seq > ?").bind(cursor).first<{ n: number }>();
  const ok = await env.DB.prepare("SELECT MAX(finished_at) AS at FROM sync_runs WHERE ok = 1").first<{ at: string | null }>();
  return {
    cursor,
    pulled_at: s?.pulled_at ?? null,
    acked_at: s?.acked_at ?? null,
    pending: pending?.n ?? 0,
    last_run: (await runs(env, 1))[0] ?? null,
    last_ok_at: ok?.at ?? null,
  };
}

// -- the local side's scheduled rounds (`bw cycle`, Phase 9, ADR 0019) -------------------------

export const KEEP_RUNS = 60;
const STEPS = ["pull", "learn", "screen"] as const;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

type Step = Record<string, number | string | boolean>;
type RunRow = { id: number; started_at: string; finished_at: string; ok: number; steps: string; pending_preferences: number | null };

/** One step's record: its outcome, counts, and short texts (an error, a reason to skip). */
function step(name: string, v: unknown): Step {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new RegistryError(`steps.${name} must be an object`, 400);
  const out: Step = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 12)) {
    if (!/^[a-z_]{1,24}$/.test(k)) continue;
    if (typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) out[k] = x;
    else if (typeof x === "string") out[k] = x.slice(0, 300);
  }
  if (typeof out.ok !== "boolean") throw new RegistryError(`steps.${name}.ok must be true or false`, 400);
  return out;
}

export async function recordRun(env: Env, body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  for (const k of ["started_at", "finished_at"]) {
    if (typeof b[k] !== "string" || !ISO.test(b[k] as string)) throw new RegistryError(`${k} must be an ISO time`, 400);
  }
  if (typeof b.ok !== "boolean") throw new RegistryError("ok must be true or false", 400);
  const raw = (b.steps ?? {}) as Record<string, unknown>;
  if (typeof raw !== "object") throw new RegistryError("steps must be an object", 400);
  const steps = Object.fromEntries(STEPS.filter((n) => n in raw).map((n) => [n, step(n, raw[n])]));
  const pending = Number.isInteger(b.pending_preferences) ? (b.pending_preferences as number) : null;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO sync_runs (started_at, finished_at, ok, steps, pending_preferences, received_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(b.started_at, b.finished_at, b.ok ? 1 : 0, JSON.stringify(steps), pending, now()),
    env.DB.prepare("DELETE FROM sync_runs WHERE id NOT IN (SELECT id FROM sync_runs ORDER BY id DESC LIMIT ?)").bind(KEEP_RUNS),
  ]);
  return { run: (await runs(env, 1))[0] };
}

export async function runs(env: Env, limit = 20) {
  const rows = await env.DB.prepare("SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?").bind(limit).all<RunRow>();
  return rows.results.map((r) => ({
    started_at: r.started_at,
    finished_at: r.finished_at,
    ok: r.ok === 1,
    steps: JSON.parse(r.steps) as Record<string, Step>,
    pending_preferences: r.pending_preferences,
  }));
}
