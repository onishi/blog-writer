#!/usr/bin/env node
// Compare this engine's prompts with Python's: node check-cases.ts <artifact-dir> <cases.json>
// cases.json comes from `bw prompt-cases --out`. Prints a JSON report; exit 0 when every prompt
// matches, 1 when one differs, 2 on bad arguments or an artifact that does not verify.

import { readFileSync } from "node:fs";
import { loadArtifact } from "../artifact-loader/loader.mjs";
import { WritingEngine } from "./engine.ts";

const [dir, casesPath] = process.argv.slice(2);
if (!dir || !casesPath) {
  console.error("usage: node check-cases.ts <artifact-dir> <cases.json>");
  process.exit(2);
}
const loaded = loadArtifact(dir);
if (loaded.errors.length) {
  console.log(JSON.stringify({ ok: false, errors: loaded.errors.slice(0, 20) }));
  process.exit(2);
}
const engine = new WritingEngine(loaded.manifest, loaded.data);
const cases = JSON.parse(readFileSync(casesPath, "utf8"));

function firstDiff(a: string, b: string): string {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at ${i}: python ${JSON.stringify(a.slice(Math.max(0, i - 40), i + 60))} / engine ${JSON.stringify(b.slice(Math.max(0, i - 40), i + 60))}`;
}

const failures = [];
for (const c of cases) {
  const eval_ = c.kind === "eval";
  const p = engine.prompt(c.brief, {
    useProfile: c.condition !== "rag_only",
    mode: c.mode,
    pinned: c.pinned ?? [],
    exclude: eval_ ? [c.article_id] : [],
    excludeArticle: eval_ ? c.article_id : null,
  });
  const diffs = [];
  const refs = (rs) => rs.map((r) => `${r.id}:${r.role}`).join(",");
  const mine = p.references.map((r) => ({ id: r.article.id, role: r.role }));
  if (refs(c.references) !== refs(mine)) diffs.push(`references: python ${refs(c.references)} / engine ${refs(mine)}`);
  if (c.cluster !== p.cluster) diffs.push(`cluster: python ${c.cluster} / engine ${p.cluster}`);
  if (c.prompt_version !== p.promptVersion) diffs.push(`version: python ${c.prompt_version} / engine ${p.promptVersion}`);
  if (c.system !== p.system) diffs.push("system " + firstDiff(c.system, p.system));
  if (c.user !== p.user) diffs.push("user " + firstDiff(c.user, p.user));
  if (diffs.length) failures.push({ kind: c.kind, task_id: c.task_id, condition: c.condition, diffs });
}
console.log(JSON.stringify({ ok: !failures.length, artifact_id: engine.artifactId, cases: cases.length, failed: failures.length, failures: failures.slice(0, 10) }, null, 1));
process.exit(failures.length ? 1 : 0);
