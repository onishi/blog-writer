#!/usr/bin/env node
// Write eval tasks in stages (plan -> outline -> body) with Gemini, to compare with the one-shot
// prompt on the same tasks (ROADMAP Phase 5-D, ADR 0012):
//
//   node run-stages.ts <artifact-dir> <cases.json> <out.jsonl> [--max-tasks N] [--model M] [--condition staged|staged_pref]
//
// cases.json comes from `bw prompt-cases --out`; its "eval" cases of profile_rag are the tasks.
// Each task is written as the writing service would with an author who approves the first plan
// candidate and the outline unchanged: the task's own article is left out of the references
// (leave-one-out), as in `bw run`. The key is the GEMINI_API_KEY environment variable.
//
// out.jsonl gets one line per task; tasks already in it are skipped, so a stopped run resumes.
// Import it with `bw import-runs <out.jsonl>` and score with `bw evaluate` (condition "staged").

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { loadArtifact } from "../artifact-loader/loader.mjs";
import { WritingEngine } from "./engine.ts";
import { bodyStagePrompt, checkBody, checkOutline, checkPlan, outlineStagePrompt, planStagePrompt, type StagePrompt } from "./stages.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const maxTasks = Number(flag("--max-tasks") ?? Infinity);
const model = flag("--model") ?? "gemini-3.8-flash";
// staged_pref: an artifact with approved preferences, compared with "staged" (ADR 0017)
const condition = flag("--condition") ?? "staged";
if (!["staged", "staged_pref"].includes(condition)) throw new Error("--condition must be staged or staged_pref");
const [dir, casesPath, outPath] = args;
if (!dir || !casesPath || !outPath) {
  console.error("usage: node run-stages.ts <artifact-dir> <cases.json> <out.jsonl> [--max-tasks N] [--model M]");
  process.exit(2);
}
const key = process.env.GEMINI_API_KEY;
if (!key) {
  console.error("set GEMINI_API_KEY");
  process.exit(2);
}
const loaded = loadArtifact(dir);
if (loaded.errors.length) {
  console.error(JSON.stringify(loaded.errors.slice(0, 20)));
  process.exit(2);
}
const engine = new WritingEngine(loaded.manifest, loaded.data);
const cases = JSON.parse(readFileSync(casesPath, "utf8")).filter((c: any) => c.kind === "eval" && c.condition === "profile_rag");
const done = new Set(
  existsSync(outPath)
    ? readFileSync(outPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l).task_id)
    : [],
);

interface Usage {
  input: number;
  output: number;
}

async function complete(p: StagePrompt, usage: Usage): Promise<string> {
  const generationConfig: Record<string, unknown> = { maxOutputTokens: 16000 };
  if (p.schema) Object.assign(generationConfig, { responseMimeType: "application/json", responseJsonSchema: p.schema });
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key! },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: p.system }] },
        contents: [{ role: "user", parts: [{ text: p.user }] }],
        generationConfig,
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 5000 * attempt));
      continue;
    }
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${body.error?.message ?? "no details"}`);
    const cand = body.candidates?.[0];
    if (!cand || (cand.finishReason && cand.finishReason !== "STOP")) throw new Error(`Gemini stopped: ${cand?.finishReason ?? "no candidates"}`);
    const u = body.usageMetadata ?? {};
    usage.input += u.promptTokenCount ?? 0;
    usage.output += (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
    const text = (cand.content?.parts ?? []).filter((x: any) => !x.thought).map((x: any) => x.text ?? "").join("");
    if (!text) throw new Error("Gemini returned nothing");
    return text;
  }
}

let ran = 0;
let failed = 0;
for (const c of cases) {
  if (done.has(c.task_id)) continue;
  if (ran >= maxTasks) break;
  ran++;
  const opts = { useProfile: true, mode: null, exclude: [c.article_id], excludeArticle: c.article_id };
  const usage = { input: 0, output: 0 };
  const started = Date.now();
  try {
    const planP = planStagePrompt(engine, c.brief, { ...opts, candidates: 1 });
    const plan = checkPlan(JSON.parse(await complete(planP, usage)).candidates?.[0]);
    const outlineP = outlineStagePrompt(engine, c.brief, plan, opts);
    const outline = checkOutline(JSON.parse(await complete(outlineP, usage)), false);
    const bodyP = bodyStagePrompt(engine, c.brief, plan, outline, opts);
    const body = checkBody({ markdown: await complete(bodyP, usage) });
    const versions = [planP, outlineP, bodyP].map((p) => p.promptVersion).join(",");
    const line = {
      task_id: c.task_id,
      article_id: c.article_id,
      condition,
      model,
      artifact_id: engine.artifactId,
      profile_id: engine.profile.id,
      prompt_version: versions,
      input_hash: createHash("sha256").update(JSON.stringify([model, versions, bodyP.system, bodyP.user])).digest("hex"),
      references: bodyP.references.map((r) => ({ id: r.article.id, title: r.article.title, role: r.role, aspects: r.aspects })),
      plan,
      outline,
      output: body.markdown,
      usage,
      duration_ms: Date.now() - started,
    };
    appendFileSync(outPath, JSON.stringify(line) + "\n");
    console.error(`${c.task_id}: ${[...body.markdown].length} chars, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  } catch (e) {
    failed++;
    console.error(`${c.task_id}: failed: ${(e as Error).message}`);
  }
}
console.log(JSON.stringify({ tasks: cases.length, ran, failed, skipped: done.size }));
process.exit(failed ? 1 : 0);
