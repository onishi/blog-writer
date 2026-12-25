// Artifact registry (ROADMAP Phase 5-B, ADR 0011).
//
// upload    files go to R2 under artifacts/<id>/; the row is 'uploading'
// register  the server reads them back and verifies them (core.mjs, the same checks as
//           `bw verify`), and builds the writing engine from them: 'staged', or 'rejected'
// activate  the author's approval: the staged (or a retired) artifact becomes the one used
//           for writing and the previous one is retired, in one D1 batch. Files are verified
//           again first, so a failure leaves the current artifact active.
// rollback  activates the artifact the current one replaced (following activations only,
//           so rolling back twice goes two steps back, as `bw rollback` does for profiles)
//
// Verified, registered artifacts never change: their files are not accepted again.

import { FILES, verifyFiles } from "../../../packages/artifact-loader/core.mjs";
import { WritingEngine } from "../../../packages/writing-engine/engine.ts";
import type { Env } from "./env.ts";
import { SCHEMAS } from "./schemas.ts";

export const ID = /^wm_[0-9a-f]{24}$/;
const FROZEN = new Set(["staged", "active", "retired"]);

export class RegistryError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 422 | 500 | 502 | 503 = 409,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}

export interface ArtifactRow {
  id: string;
  status: string;
  schema_version: string | null;
  profile_id: string | null;
  manifest: string | null;
  errors: string | null;
  created_at: string;
  registered_at: string | null;
  activated_at: string | null;
}

const now = () => new Date().toISOString();
const key = (id: string, path: string) => `artifacts/${id}/${path}`;

function event(env: Env, id: string, action: string, from: string | null, to: string | null, opts: { replaced?: string | null; actor?: string | null; note?: string | null } = {}) {
  return env.DB.prepare(
    "INSERT INTO artifact_events (id, artifact_id, action, from_status, to_status, replaced_id, actor, note, created_at)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), id, action, from, to, opts.replaced ?? null, opts.actor ?? null, opts.note ?? null, now());
}

export async function get(env: Env, id: string): Promise<ArtifactRow | null> {
  return env.DB.prepare("SELECT * FROM artifacts WHERE id = ?").bind(id).first<ArtifactRow>();
}

export async function active(env: Env): Promise<ArtifactRow | null> {
  return env.DB.prepare("SELECT * FROM artifacts WHERE status = 'active'").first<ArtifactRow>();
}

export async function list(env: Env): Promise<ArtifactRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, status, schema_version, profile_id, errors, created_at, registered_at, activated_at" +
      " FROM artifacts ORDER BY created_at DESC, id",
  ).all<ArtifactRow>();
  return results;
}

/** The evaluation behind each registered artifact (evaluation.json: aggregates only). Registered
 * files were verified and never change, so the file is read as it is. */
export async function evaluations(env: Env) {
  const rows = (await list(env)).filter((r) => FROZEN.has(r.status));
  return Promise.all(
    rows.map(async (r) => {
      const obj = await env.ARTIFACTS.get(key(r.id, "evaluation.json"));
      let evaluation = null;
      try {
        evaluation = obj ? JSON.parse(await obj.text()) : null;
      } catch {
        evaluation = null;
      }
      return { id: r.id, status: r.status, profile_id: r.profile_id, created_at: r.created_at, activated_at: r.activated_at, evaluation };
    }),
  );
}

export async function events(env: Env, id?: string) {
  const sql = "SELECT * FROM artifact_events" + (id ? " WHERE artifact_id = ?" : "") + " ORDER BY created_at, rowid";
  const stmt = env.DB.prepare(sql);
  return (await (id ? stmt.bind(id) : stmt).all()).results;
}

export async function upload(env: Env, id: string, path: string, body: ArrayBuffer, actor: string | null): Promise<void> {
  if (!ID.test(id)) throw new RegistryError(`not an artifact id: ${id}`, 400);
  if (path !== "manifest.json" && !(path in FILES)) throw new RegistryError(`not a file of the artifact contract: ${path}`, 400);
  const row = await get(env, id);
  if (row && FROZEN.has(row.status)) throw new RegistryError(`${id} is ${row.status}; registered artifacts do not change`);
  await env.ARTIFACTS.put(key(id, path), body);
  if (!row) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO artifacts (id, status, created_at) VALUES (?, 'uploading', ?)").bind(id, now()),
      event(env, id, "upload", null, "uploading", { actor }),
    ]);
  } else if (row.status === "rejected") {
    await env.DB.batch([
      env.DB.prepare("UPDATE artifacts SET status = 'uploading', errors = NULL WHERE id = ?").bind(id),
      event(env, id, "upload", "rejected", "uploading", { actor }),
    ]);
  }
}

/** Read an artifact's files back from R2 and verify them. */
export async function load(env: Env, id: string) {
  const files: Record<string, Uint8Array> = {};
  let manifest: Uint8Array | null = null;
  let cursor: string | undefined;
  do {
    const page = await env.ARTIFACTS.list({ prefix: key(id, ""), cursor });
    for (const o of page.objects) {
      const obj = await env.ARTIFACTS.get(o.key);
      if (!obj) continue;
      const bytes = new Uint8Array(await obj.arrayBuffer());
      const path = o.key.slice(key(id, "").length);
      if (path === "manifest.json") manifest = bytes;
      else files[path] = bytes;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if (!manifest) return { errors: ["manifest.json: missing"], engine: null, manifest: null };
  const v = verifyFiles(manifest, files, SCHEMAS, id);
  if (v.errors.length) return { errors: v.errors, engine: null, manifest: v.manifest ?? null };
  try {
    return { errors: [] as string[], engine: new WritingEngine(v.manifest, v.data), manifest: v.manifest };
  } catch (e) {
    return { errors: [`writing engine: ${(e as Error).message}`], engine: null, manifest: v.manifest };
  }
}

export async function register(env: Env, id: string, actor: string | null): Promise<ArtifactRow> {
  const row = await get(env, id);
  if (!row) throw new RegistryError(`no artifact ${id}; upload its files first`, 404);
  if (FROZEN.has(row.status)) return row; // registering again changes nothing
  const { errors, manifest } = await load(env, id);
  if (errors.length) {
    await env.DB.batch([
      env.DB.prepare("UPDATE artifacts SET status = 'rejected', errors = ? WHERE id = ?").bind(JSON.stringify(errors), id),
      event(env, id, "reject", row.status, "rejected", { actor, note: errors[0] }),
    ]);
    throw new RegistryError(`${id} does not verify`, 422, errors);
  }
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE artifacts SET status = 'staged', errors = NULL, schema_version = ?, profile_id = ?, manifest = ?, registered_at = ? WHERE id = ?",
    ).bind(manifest.schema_version, manifest.profile.id, JSON.stringify(manifest), now(), id),
    event(env, id, "register", row.status, "staged", { actor }),
  ]);
  return (await get(env, id))!;
}

async function switchTo(env: Env, id: string, action: "activate" | "rollback", actor: string | null, note: string | null) {
  const row = await get(env, id);
  if (!row) throw new RegistryError(`no artifact ${id}`, 404);
  if (row.status === "active") return row;
  if (row.status !== "staged" && row.status !== "retired") {
    throw new RegistryError(`${id} is ${row.status}; only staged or retired artifacts can be activated`);
  }
  const { errors } = await load(env, id);
  if (errors.length) throw new RegistryError(`${id} no longer verifies; the current artifact stays active`, 422, errors);
  const current = await active(env);
  const at = now();
  const stmts = [];
  // retire only if the target is still as we found it, so a lost race switches nothing
  if (current) {
    stmts.push(
      env.DB.prepare(
        "UPDATE artifacts SET status = 'retired' WHERE id = ? AND status = 'active'" +
          " AND EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND status = ?)",
      ).bind(current.id, id, row.status),
    );
  }
  stmts.push(
    env.DB.prepare("UPDATE artifacts SET status = 'active', activated_at = ? WHERE id = ? AND status = ?").bind(at, id, row.status),
    event(env, id, action, row.status, "active", { replaced: current?.id ?? null, actor, note }),
  );
  await env.DB.batch(stmts);
  const after = await active(env);
  if (after?.id !== id) throw new RegistryError("another change came first; nothing was switched");
  return after;
}

export function activate(env: Env, id: string, actor: string | null, note: string | null = null) {
  return switchTo(env, id, "activate", actor, note);
}

export async function rollback(env: Env, actor: string | null, note: string | null = null) {
  const current = await active(env);
  if (!current) throw new RegistryError("no active artifact", 404);
  const last = await env.DB.prepare(
    "SELECT replaced_id FROM artifact_events WHERE artifact_id = ? AND action = 'activate' ORDER BY created_at DESC, rowid DESC LIMIT 1",
  )
    .bind(current.id)
    .first<{ replaced_id: string | null }>();
  if (!last?.replaced_id) throw new RegistryError(`${current.id} did not replace another artifact; nothing to roll back to`);
  return switchTo(env, last.replaced_id, "rollback", actor, note);
}

// one engine per artifact per isolate: artifacts never change, so it is never stale
const engines = new Map<string, WritingEngine>();

/** The writing engine of a registered artifact (the active one when id is omitted). */
export async function engineFor(env: Env, id?: string): Promise<WritingEngine> {
  const row = id ? await get(env, id) : await active(env);
  if (!row) throw new RegistryError(id ? `no artifact ${id}` : "no active artifact; register and activate one", 404);
  if (!FROZEN.has(row.status)) throw new RegistryError(`${row.id} is ${row.status}, not registered`);
  const hit = engines.get(row.id);
  if (hit) return hit;
  const { errors, engine } = await load(env, row.id);
  if (!engine) throw new RegistryError(`${row.id} no longer verifies`, 422, errors);
  engines.set(row.id, engine);
  return engine;
}
