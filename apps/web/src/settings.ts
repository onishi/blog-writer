// Settings of the writing service: the default format for copying a body, and options for
// はてな記法. Stored in D1 so every browser sees the same; unknown keys and bad values are refused.

import type { Env } from "./env.ts";
import { RegistryError } from "./registry.ts";

export interface Settings {
  /** The format a finished body is shown and copied in first. */
  format: "markdown" | "hatena";
  hatena: {
    /** `* 見出し` instead of `*見出し`. */
    heading_space: boolean;
    /** `- 項目` / `+ 項目` instead of `-項目`. */
    list_space: boolean;
  };
}

export const DEFAULTS: Settings = { format: "markdown", hatena: { heading_space: false, list_space: false } };

export async function get(env: Env): Promise<Settings> {
  const rows = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  const stored = Object.fromEntries(rows.results.map((r) => [r.key, JSON.parse(r.value)]));
  return { format: stored.format ?? DEFAULTS.format, hatena: { ...DEFAULTS.hatena, ...(stored.hatena ?? {}) } };
}

function check(input: unknown): Partial<Settings> {
  const bad = (why: string) => new RegistryError(`bad settings: ${why}`, 400);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("not an object");
  const out: Partial<Settings> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === "format") {
      if (v !== "markdown" && v !== "hatena") throw bad("format is markdown or hatena");
      out.format = v;
    } else if (k === "hatena") {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("hatena is an object");
      for (const [hk, hv] of Object.entries(v)) {
        if (!(hk in DEFAULTS.hatena)) throw bad(`unknown hatena.${hk}`);
        if (typeof hv !== "boolean") throw bad(`hatena.${hk} is true or false`);
      }
      out.hatena = v as Settings["hatena"];
    } else throw bad(`unknown key ${k}`);
  }
  return out;
}

/** Change some settings; the others stay. Returns all of them. */
export async function put(env: Env, input: unknown): Promise<Settings> {
  const change = check(input);
  const now = new Date().toISOString();
  const cur = await get(env);
  const next: Settings = { format: change.format ?? cur.format, hatena: { ...cur.hatena, ...(change.hatena ?? {}) } };
  const upsert = (key: string, value: unknown) =>
    env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(
      key,
      JSON.stringify(value),
      now,
    );
  await env.DB.batch([upsert("format", next.format), upsert("hatena", next.hatena)]);
  return next;
}
