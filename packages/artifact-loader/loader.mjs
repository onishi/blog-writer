// Load and verify a writing-model artifact directory (SPEC §7.3, ADR 0009).
// Reads the files and the schemas from disk; the checks themselves are in core.mjs.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { FILES, verifyFiles } from "./core.mjs";

export { FILES, SUPPORTED, artifactId, schemaErrors, verifyFiles } from "./core.mjs";

const DEFAULT_SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "schema");

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** The artifact schemas in a directory (packages/schema), by name: { manifest: {...}, ... }. */
export function readSchemas(schemaDir = DEFAULT_SCHEMA_DIR) {
  const names = ["manifest", ...new Set(Object.values(FILES))];
  return Object.fromEntries(
    names.map((n) => [n, JSON.parse(readFileSync(join(schemaDir, "artifact", `${n}.schema.json`), "utf8"))]),
  );
}

/** Verify and load an artifact directory. Same result as verifyFiles. */
export function loadArtifact(root, schemaDir = DEFAULT_SCHEMA_DIR) {
  let manifestRaw;
  try {
    manifestRaw = readFileSync(join(root, "manifest.json"));
  } catch (e) {
    return { artifactId: null, errors: [`manifest.json: ${e.message}`], data: {} };
  }
  const files = {};
  for (const p of walk(root)) {
    const rel = relative(root, p).split("\\").join("/");
    if (rel !== "manifest.json") files[rel] = readFileSync(p);
  }
  return verifyFiles(manifestRaw, files, readSchemas(schemaDir), basename(root));
}
