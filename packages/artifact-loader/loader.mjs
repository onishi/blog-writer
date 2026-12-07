// Load and verify a writing-model artifact directory (SPEC §7.3, ADR 0009).
// The same checks as learning/src/bw/artifact.py `verify`, from another runtime, so the
// JSON Schemas in packages/schema are the contract between the two.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPORTED = new Set(["artifact-2"]);
export const FILES = {
  "profiles/global.json": "profile-global",
  "profiles/title.json": "profile-scope",
  "profiles/structure.json": "profile-scope",
  "profiles/clusters.json": "profile-clusters",
  "features/articles.jsonl": "feature-article",
  "examples/positive.jsonl": "example",
  "examples/negative.jsonl": "example",
  "preferences.jsonl": "preference",
  "corpus/articles.jsonl": "corpus-article",
  "corpus/chunks.jsonl": "corpus-chunk",
  "evaluation.json": "evaluation",
};
const DEFAULT_SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "schema");
const KNOWN = new Set(["$schema", "$id", "$defs", "$ref", "title", "description", "type", "const",
  "enum", "properties", "required", "additionalProperties", "items", "minimum", "maximum",
  "minLength", "pattern"]);

// -- JSON Schema subset (same as learning/src/bw/jsonschema.py) -------------------------

function typeOk(v, t) {
  switch (t) {
    case "object": return v !== null && typeof v === "object" && !Array.isArray(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "integer": return Number.isInteger(v);
    case "number": return typeof v === "number";
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
  }
  throw new Error(`unknown type ${t}`);
}

const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Python's len() counts code points, not UTF-16 units
const cpLength = (s) => [...s].length;

export function schemaErrors(value, schema, root = schema, path = "$") {
  for (const k of Object.keys(schema)) {
    if (!KNOWN.has(k)) throw new Error(`${path}: unsupported schema keyword ${k}`);
  }
  if (schema.$ref) {
    if (!schema.$ref.startsWith("#/$defs/")) throw new Error(`${path}: unsupported $ref`);
    return schemaErrors(value, root.$defs[schema.$ref.slice(8)], root, path);
  }
  const out = [];
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(value, t))) {
      return [`${path}: expected ${types.join("/")}`];
    }
  }
  if ("const" in schema && !deepEqual(value, schema.const)) out.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) out.push(`${path}: not in enum`);
  if (typeof value === "string") {
    if (cpLength(value) < (schema.minLength ?? 0)) out.push(`${path}: too short`);
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) out.push(`${path}: does not match ${schema.pattern}`);
  }
  if (typeof value === "number") {
    if ("minimum" in schema && value < schema.minimum) out.push(`${path}: below minimum`);
    if ("maximum" in schema && value > schema.maximum) out.push(`${path}: above maximum`);
  }
  if (typeOk(value, "object")) {
    const props = schema.properties ?? {};
    for (const k of schema.required ?? []) if (!(k in value)) out.push(`${path}: missing ${k}`);
    const extra = schema.additionalProperties ?? true;
    for (const [k, v] of Object.entries(value)) {
      if (k in props) out.push(...schemaErrors(v, props[k], root, `${path}.${k}`));
      else if (extra === false) out.push(`${path}: unexpected ${k}`);
      else if (typeof extra === "object") out.push(...schemaErrors(v, extra, root, `${path}.${k}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => out.push(...schemaErrors(v, schema.items, root, `${path}[${i}]`)));
  }
  return out;
}

// -- artifact id: same canonical JSON as Python's json.dumps(sort_keys=True, ensure_ascii=False)

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(", ")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}: ${canonical(v[k])}`).join(", ")}}`;
  }
  return JSON.stringify(v);
}
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export function artifactId(manifest) {
  const keyed = {};
  for (const k of ["schema_version", "dataset", "profile", "versions", "models", "embedding", "index", "feedback"]) {
    keyed[k] = manifest[k];
  }
  keyed.files = Object.fromEntries(Object.entries(manifest.files).map(([p, e]) => [p, e.sha256]));
  return "wm_" + sha256(canonical(keyed)).slice(0, 24);
}

// -- verify / load -------------------------------------------------------------------

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function parse(raw, path) {
  const text = raw.toString("utf8");
  if (path.endsWith(".jsonl")) return text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
  return [JSON.parse(text)];
}

/** Verify and load. Returns { artifactId, errors, data } where data maps file -> records. */
export function loadArtifact(root, schemaDir = DEFAULT_SCHEMA_DIR) {
  const schema = (name) => JSON.parse(readFileSync(join(schemaDir, "artifact", `${name}.schema.json`), "utf8"));
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  } catch (e) {
    return { artifactId: null, errors: [`manifest.json: ${e.message}`], data: {} };
  }
  if (!SUPPORTED.has(manifest?.schema_version)) {
    return { artifactId: null, errors: [`schema version ${JSON.stringify(manifest?.schema_version)} is not supported`], data: {} };
  }
  const errors = schemaErrors(manifest, schema("manifest")).map((e) => `manifest.json ${e}`);
  if (errors.length) return { artifactId: manifest.artifact_id, errors, data: {} };
  const id = manifest.artifact_id;
  if (id !== artifactId(manifest)) errors.push("artifact id does not match the manifest's content");
  if (basename(root) !== id) errors.push(`directory ${basename(root)} is not named after the artifact ${id}`);
  const listed = new Set(Object.keys(manifest.files));
  const contract = Object.keys(FILES);
  if (listed.size !== contract.length || !contract.every((f) => listed.has(f))) errors.push("files listed differ from the contract");
  const onDisk = walk(root).map((p) => relative(root, p).split("\\").join("/")).filter((p) => p !== "manifest.json");
  const extra = onDisk.filter((p) => !listed.has(p));
  if (extra.length) errors.push(`files not in the manifest: ${extra.join(", ")}`);
  const data = {};
  for (const p of contract.filter((f) => listed.has(f)).sort()) {
    const entry = manifest.files[p];
    let raw;
    try { raw = readFileSync(join(root, p)); } catch { errors.push(`${p}: missing`); continue; }
    if (raw.length !== entry.bytes || sha256(raw) !== entry.sha256) { errors.push(`${p}: hash or size does not match the manifest`); continue; }
    let recs;
    try { recs = parse(raw, p); } catch (e) { errors.push(`${p}: not JSON (${e.message})`); continue; }
    if (p.endsWith(".jsonl") && recs.length !== entry.records) errors.push(`${p}: ${recs.length} records, manifest says ${entry.records}`);
    const s = schema(FILES[p]);
    recs.forEach((r, i) => schemaErrors(r, s).slice(0, 5).forEach((e) => errors.push(`${p}#${i} ${e}`)));
    data[p] = recs;
  }
  if (!errors.length) errors.push(...references(manifest, data));
  return { artifactId: id, errors, data, manifest };
}

function references(manifest, data) {
  const errors = [];
  const articles = new Map(data["corpus/articles.jsonl"].map((a) => [a.id, a]));
  const pid = manifest.profile.id;
  for (const p of ["profiles/global.json", "profiles/title.json", "profiles/structure.json", "profiles/clusters.json", "evaluation.json"]) {
    if (data[p][0].profile_id !== pid) errors.push(`${p}: profile is not the manifest's ${pid}`);
  }
  const seen = new Set();
  for (const c of data["corpus/chunks.jsonl"]) {
    if (seen.has(c.id)) errors.push(`chunk ${c.id}: duplicate id`);
    seen.add(c.id);
    if (c.chunker !== manifest.index.chunker) errors.push(`chunk ${c.id}: chunker ${c.chunker} != index ${manifest.index.chunker}`);
    const a = articles.get(c.article_id);
    // offsets count code points, like Python string indices
    if (!a) errors.push(`chunk ${c.id}: no article ${c.article_id}`);
    else if ([...a.text].slice(c.start, c.end).join("") !== c.text) errors.push(`chunk ${c.id}: text is not the article's span`);
  }
  for (const p of ["features/articles.jsonl", "examples/positive.jsonl", "examples/negative.jsonl"]) {
    for (const r of data[p]) if (!articles.has(r.article_id)) errors.push(`${p}: no article ${r.article_id}`);
  }
  const rules = [...data["profiles/global.json"][0].rules, ...data["profiles/title.json"][0].rules, ...data["profiles/structure.json"][0].rules];
  for (const c of data["profiles/clusters.json"][0].clusters) {
    rules.push(...c.rules);
    for (const m of [...c.member_ids, ...c.representative_ids]) if (!articles.has(m)) errors.push(`cluster ${c.index}: no article ${m}`);
  }
  for (const r of rules) {
    if (Array.isArray(r.evidence)) {
      for (const e of r.evidence) if (e.article_id && !articles.has(e.article_id)) errors.push(`rule ${r.id}: evidence from unknown article ${e.article_id}`);
    }
  }
  return errors;
}
