#!/usr/bin/env node
// Usage: node verify.mjs <artifact dir> [--schema-dir DIR]
// Prints a JSON summary; exit 0 if the artifact verifies, 1 if not, 2 on usage errors.
import { loadArtifact } from "./loader.mjs";

const args = process.argv.slice(2);
const i = args.indexOf("--schema-dir");
const schemaDir = i >= 0 ? args.splice(i, 2)[1] : undefined;
if (args.length !== 1) {
  console.error("usage: verify.mjs <artifact dir> [--schema-dir DIR]");
  process.exit(2);
}
const { artifactId, errors, data, manifest } = loadArtifact(args[0], schemaDir);
const counts = Object.fromEntries(Object.entries(data).map(([p, r]) => [p, r.length]));
console.log(JSON.stringify({
  artifact_id: artifactId,
  ok: errors.length === 0,
  errors: errors.slice(0, 20),
  profile_id: manifest?.profile?.id ?? null,
  articles: counts["corpus/articles.jsonl"] ?? 0,
  chunks: counts["corpus/chunks.jsonl"] ?? 0,
}));
process.exit(errors.length === 0 ? 0 : 1);
