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
  return { cursor, pulled_at: s?.pulled_at ?? null, acked_at: s?.acked_at ?? null, pending: pending?.n ?? 0 };
}
