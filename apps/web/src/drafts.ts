// Drafts written in stages, each reviewed by the author (ROADMAP Phase 5-D, ADR 0012).
//
//   brief -> plan candidates -> (approve one) -> outline -> (approve) -> body -> (approve)
//
// - A draft keeps the artifact that was active when it started; switching the active artifact
//   later does not change it (ROADMAP 5-B).
// - Nothing is generated from an unapproved stage: an outline needs an approved plan, a body
//   an approved outline.
// - Nothing is overwritten. An edit is a new version; approval moves a pointer; a change of
//   the brief bumps brief_rev. A version made from something no longer current is "stale":
//   shown as such, never replaced, and it cannot be approved or built on.
// - Every LLM call is recorded in `generations` with the artifact, model, prompt version,
//   input hash and references.

import { type Brief, makeBrief, type PromptOptions } from "../../../packages/writing-engine/engine.ts";
import { blockKey, carryBlockIds, joinBlocks, moveBlocks, spliceBlocks, splitBlocks } from "../../../packages/writing-engine/blocks.ts";
import { LENGTH_ORDER, breakdown, draftMetrics, lengthBand } from "./metrics.ts";
import * as sync from "./sync.ts";
import { checkFacts, checkLinks, FACTS_VERSION } from "../../../packages/writing-engine/facts.ts";
import {
  bodyStagePrompt,
  checkBody,
  checkOutline,
  checkPlan,
  type Outline,
  outlineRefs,
  reviseStagePrompt,
  titleStagePrompt,
  outlineStagePrompt,
  PLAN_CANDIDATES,
  type Plan,
  planStagePrompt,
  type StagePrompt,
  consistencyStagePrompt,
} from "../../../packages/writing-engine/stages.ts";
import type { Env } from "./env.ts";
import { type LLMRequest, type Provider } from "./llm.ts";
import * as registry from "./registry.ts";
import { RegistryError } from "./registry.ts";

export type Kind = "plan" | "outline" | "body";
const UPSTREAM: Record<Kind, Kind | null> = { plan: null, outline: "plan", body: "outline" };
const APPROVED = { plan: "approved_plan_id", outline: "approved_outline_id", body: "approved_body_id" } as const;
const CHECK = { plan: checkPlan, outline: checkOutline, body: checkBody };
export const STAGES = ["plan", "outline", "body", "proofread"] as const;

export interface BriefInput {
  theme: string;
  key_points?: string[];
  purpose?: string;
  audience?: string;
  target_length?: number;
  memo?: string;
}

export const MAX_MEMO = 20000;

export interface Options {
  use_profile: boolean;
  mode: number | null;
  pinned: [string, string[]][];
  /** 年代: references chosen from articles published in [from, to]; null: every year. */
  years: [number, number] | null;
}

interface DraftRow {
  id: string;
  brief: string;
  options: string;
  brief_rev: number;
  artifact_id: string;
  approved_plan_id: string | null;
  approved_outline_id: string | null;
  approved_body_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  title: string | null;
  completed_body_id: string | null;
  completed_at: string | null;
  learning_excluded: number;
  rating: number | null;
  rating_note: string | null;
  rated_at: string | null;
  difficulty: number | null;
  hatena_url: string | null;
  hatena_preview_url: string | null;
  hatena_posted_at: string | null;
}

interface VersionRow {
  id: string;
  draft_id: string;
  kind: Kind;
  status: "proposed" | "rejected";
  content: string;
  brief_rev: number;
  based_on: string | null;
  parent_id: string | null;
  generation_id: string | null;
  actor: string | null;
  created_at: string;
}

// -- ids and small helpers ----------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastMs = 0;
let lastRand = 0n;

/** prefix_<ULID>, time-ordered (monotonic within an isolate), as ids.ulid in Python. */
export function ulid(prefix: string): string {
  const ms = Date.now();
  let rand: bigint;
  if (ms <= lastMs) {
    rand = lastRand + 1n;
  } else {
    const b = crypto.getRandomValues(new Uint8Array(10));
    rand = b.reduce((v, x) => (v << 8n) | BigInt(x), 0n);
    lastMs = ms;
  }
  lastRand = rand;
  let value = (BigInt(Math.max(ms, lastMs)) << 80n) | (rand & ((1n << 80n) - 1n));
  let s = "";
  for (let i = 0; i < 26; i++) {
    s = CROCKFORD[Number(value & 31n)] + s;
    value >>= 5n;
  }
  return `${prefix}_${s}`;
}

const now = () => new Date().toISOString();

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function event(env: Env, draftId: string, action: string, versionId: string | null, actor: string | null, note: string | null = null) {
  return env.DB.prepare("INSERT INTO draft_events (id, draft_id, action, version_id, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
    ulid("dev"),
    draftId,
    action,
    versionId,
    actor,
    note,
    now(),
  );
}

export function checkBrief(b: BriefInput): Brief {
  if (!b || typeof b.theme !== "string") throw new RegistryError("a brief needs a theme", 400);
  if (b.key_points !== undefined && !(Array.isArray(b.key_points) && b.key_points.every((p) => typeof p === "string"))) {
    throw new RegistryError("key_points must be a list of strings", 400);
  }
  const length = b.target_length ?? 1500;
  if (!Number.isInteger(length) || length < 200 || length > 20000) throw new RegistryError("target_length must be 200-20000", 400);
  if (b.memo !== undefined && typeof b.memo !== "string") throw new RegistryError("memo must be a string", 400);
  const memo = (b.memo ?? "").trim();
  if ([...memo].length > MAX_MEMO) throw new RegistryError(`memo is at most ${MAX_MEMO} characters`, 400);
  try {
    const brief = makeBrief(b.theme, b.key_points ?? [], b.purpose ?? "", b.audience ?? "", length);
    return memo ? { ...brief, memo } : brief;
  } catch (e) {
    throw new RegistryError((e as Error).message, 400);
  }
}

function checkOptions(o: Partial<Options> | undefined): Options {
  const pinned = o?.pinned ?? [];
  if (!Array.isArray(pinned) || !pinned.every((p) => Array.isArray(p) && typeof p[0] === "string" && Array.isArray(p[1]))) {
    throw new RegistryError("pinned must be a list of [article id, [aspects]]", 400);
  }
  const mode = o?.mode ?? null;
  if (mode !== null && !Number.isInteger(mode)) throw new RegistryError("mode must be a cluster index or null", 400);
  const years = o?.years ?? null;
  if (
    years !== null &&
    !(Array.isArray(years) && years.length === 2 && years.every((y) => Number.isInteger(y) && y >= 1990 && y <= 2100) && years[0] <= years[1])
  ) {
    throw new RegistryError("years must be [from, to] (1990-2100, from <= to) or null", 400);
  }
  return { use_profile: o?.use_profile ?? true, mode, pinned, years };
}

function promptOptions(o: Options): PromptOptions {
  return { useProfile: o.use_profile, mode: o.mode, pinned: o.pinned, years: o.years ?? null };
}

// -- reading ------------------------------------------------------------------------------

async function row(env: Env, id: string): Promise<DraftRow> {
  const d = await env.DB.prepare("SELECT * FROM drafts WHERE id = ?").bind(id).first<DraftRow>();
  if (!d) throw new RegistryError(`no draft ${id}`, 404);
  return d;
}

async function versions(env: Env, id: string): Promise<VersionRow[]> {
  return (await env.DB.prepare("SELECT * FROM draft_versions WHERE draft_id = ? ORDER BY created_at, id").bind(id).all<VersionRow>()).results;
}

/** Why a version cannot be built on, or null if it is current:
 * "brief" (made for an older brief), "upstream" (made from a plan/outline that is no longer
 * the approved one) or "upstream_stale" (its approved upstream is stale itself). */
export type Stale = "brief" | "upstream" | "upstream_stale";
const STALE_TEXT: Record<Stale, string> = {
  brief: "the brief changed after it was made",
  upstream: "made from a version upstream that is no longer the approved one",
  upstream_stale: "the approved version upstream is stale",
};

function staleness(d: DraftRow, byId: Map<string, VersionRow>, v: VersionRow): Stale | null {
  if (v.brief_rev !== d.brief_rev) return "brief";
  const up = UPSTREAM[v.kind];
  if (!up) return null;
  const approvedUp = d[APPROVED[up]];
  const upRow = approvedUp ? byId.get(approvedUp) : undefined;
  if (v.based_on !== approvedUp || !upRow) return "upstream";
  return staleness(d, byId, upRow) ? "upstream_stale" : null;
}

/**
 * The blocks' IDs of every body version (ROADMAP Phase 6), worked out from the versions' history
 * rather than stored: a generated body gets new IDs (`<version id>.<index>`), and a version made
 * from another carries its parent's (carryBlockIds). `vs` is in creation order, parents first.
 */
function blockIds(vs: VersionRow[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const blocksOf = new Map<string, string[]>();
  for (const v of vs) {
    if (v.kind !== "body") continue;
    const blocks = splitBlocks((JSON.parse(v.content) as { markdown: string }).markdown);
    blocksOf.set(v.id, blocks);
    const fresh = (j: number) => `${v.id}.${j}`;
    const p = v.parent_id ? out.get(v.parent_id) : undefined;
    out.set(v.id, p ? carryBlockIds(blocksOf.get(v.parent_id!)!, p, blocks, fresh) : blocks.map((_, j) => fresh(j)));
  }
  return out;
}

/** The draft as the author sees it: each version with whether it is approved or stale. */
export async function view(env: Env, id: string) {
  const d = await row(env, id);
  const vs = await versions(env, id);
  const byId = new Map(vs.map((v) => [v.id, v]));
  const revs = await env.DB.prepare("SELECT version_id, note FROM draft_events WHERE draft_id = ? AND action = 'revise'")
    .bind(id)
    .all<{ version_id: string; note: string }>();
  const revision = new Map(revs.results.map((r) => [r.version_id, JSON.parse(r.note) as { from: string; start: number; end: number; instruction: string }]));
  const moves = await env.DB.prepare("SELECT version_id FROM draft_events WHERE draft_id = ? AND action = 'move'").bind(id).all<{ version_id: string }>();
  const moved = new Set(moves.results.map((r) => r.version_id));
  const locked = await lockedKeys(env, id);
  const ids = blockIds(vs);
  const shown = vs.map((v) => ({
    id: v.id,
    kind: v.kind,
    status: v.status,
    approved: d[APPROVED[v.kind]] === v.id,
    stale: staleness(d, byId, v),
    content: JSON.parse(v.content),
    based_on: v.based_on,
    parent_id: v.parent_id,
    revision: revision.get(v.id) ?? null,
    // made by moving blocks (↑ ↓): the same text in another order
    moved: moved.has(v.id),
    // body blocks the author locked against AI revision, by position in this version
    locked_blocks: v.kind === "body" ? lockedIn((JSON.parse(v.content) as { markdown: string }).markdown, locked) : [], // a partial revision: from which version, which blocks, the instruction
    // body blocks' stable IDs: a block keeps its ID through edits, revisions and moves
    block_ids: ids.get(v.id) ?? [],
    generation_id: v.generation_id,
    actor: v.actor,
    created_at: v.created_at,
  }));
  const current = (k: Kind) => {
    const a = d[APPROVED[k]];
    return a && !staleness(d, byId, byId.get(a)!) ? a : null;
  };
  // the first stage without a current approval is where the author is
  const body = current("body");
  const stage = !current("plan") ? "plan" : !current("outline") ? "outline" : !body ? "body" : d.completed_body_id === body ? "done" : "proofread";
  const gens = await env.DB.prepare(
    "SELECT id, kind, artifact_id, provider, model, prompt_version, input_hash, refs, cluster, input_tokens, output_tokens, duration_ms, error, created_at" +
      " FROM generations WHERE draft_id = ? ORDER BY created_at, id",
  )
    .bind(id)
    .all<Record<string, unknown>>();
  return {
    id: d.id,
    stage,
    artifact_id: d.artifact_id,
    brief: JSON.parse(d.brief) as Brief,
    options: JSON.parse(d.options) as Options,
    brief_rev: d.brief_rev,
    approved: { plan: d.approved_plan_id, outline: d.approved_outline_id, body: d.approved_body_id },
    completed: d.completed_body_id ? { body: d.completed_body_id, at: d.completed_at } : null,
    // the article's title: set in proofreading, else the approved plan's
    title: d.title ?? (d.approved_plan_id ? ((byId.get(d.approved_plan_id) && (JSON.parse(byId.get(d.approved_plan_id)!.content) as { title: string }).title) ?? null) : null),
    title_set: d.title != null,
    learning_excluded: !!d.learning_excluded,
    rating: d.rating == null ? null : { score: d.rating, note: d.rating_note, at: d.rated_at },
    difficulty: d.difficulty,
    // はてなブログへ下書きとして送ったか (ADR 0023); `configured`: the Worker has the secrets
    hatena: {
      configured: !!(env.HATENA_ID && env.HATENA_BLOG_ID && env.HATENA_API_KEY),
      sent: d.hatena_posted_at ? { url: d.hatena_url, preview: d.hatena_preview_url, at: d.hatena_posted_at } : null,
    },
    versions: shown,
    generations: gens.results.map((g) => ({ ...g, refs: JSON.parse(g.refs as string) })),
    created_by: d.created_by,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
}

export async function list(env: Env) {
  const { results } = await env.DB.prepare("SELECT id FROM drafts ORDER BY updated_at DESC").all<{ id: string }>();
  // a personal service has few drafts; the stage comes from the same rules as the draft view
  return Promise.all(
    results.map(async ({ id }) => {
      const v = await view(env, id);
      return { id, theme: v.brief.theme, stage: v.stage, artifact_id: v.artifact_id, updated_at: v.updated_at };
    }),
  );
}

/** The articles the engine would lend to this draft's prompts, and the writing mode it picks
 * (過去記事調査). The author checks them and can pin others through the options. */
export async function research(env: Env, id: string) {
  const d = await row(env, id);
  const engine = await registry.engineFor(env, d.artifact_id);
  const ctx = engine.context(JSON.parse(d.brief) as Brief, promptOptions(JSON.parse(d.options) as Options));
  const cluster = engine.profile.clusters.find((c) => c.index === ctx.cluster);
  return {
    artifact_id: engine.artifactId,
    cluster: cluster ? { index: cluster.index, name: cluster.name, description: cluster.description } : null,
    references: ctx.references.map((r) => ({
      id: r.article.id,
      title: r.article.title,
      published_at: r.article.published_at,
      role: r.role,
      score: r.score,
      aspects: r.aspects,
    })),
  };
}

// -- changing -----------------------------------------------------------------------------

/** Start a draft on the active artifact (or the one named). Returns it with the references
 * the engine would use, so the author can check them before generating (過去記事調査). */
export async function create(env: Env, input: BriefInput & { options?: Partial<Options>; artifact_id?: string }, actor: string | null) {
  const brief = checkBrief(input);
  const options = checkOptions(input.options);
  const engine = await registry.engineFor(env, input.artifact_id);
  try {
    engine.context(brief, promptOptions(options)); // check mode and pinned articles now
  } catch (e) {
    throw new RegistryError((e as Error).message, 400);
  }
  const id = ulid("dr");
  const at = now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO drafts (id, brief, options, brief_rev, artifact_id, created_by, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
    ).bind(id, JSON.stringify(brief), JSON.stringify(options), engine.artifactId, actor, at, at),
    event(env, id, "create", null, actor),
  ]);
  return { ...(await view(env, id)), research: await research(env, id) };
}

/** Change the brief or options. What was made for the old brief stays, marked stale. */
export async function updateBrief(env: Env, id: string, input: BriefInput & { options?: Partial<Options> }, actor: string | null) {
  const d = await row(env, id);
  const brief = checkBrief(input);
  const options = checkOptions(input.options ?? JSON.parse(d.options));
  const engine = await registry.engineFor(env, d.artifact_id);
  try {
    engine.context(brief, promptOptions(options));
  } catch (e) {
    throw new RegistryError((e as Error).message, 400);
  }
  if (JSON.stringify(brief) === d.brief && JSON.stringify(options) === d.options) return view(env, id);
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET brief = ?, options = ?, brief_rev = brief_rev + 1, updated_at = ? WHERE id = ?").bind(
      JSON.stringify(brief),
      JSON.stringify(options),
      now(),
      id,
    ),
    event(env, id, "brief", null, actor),
  ]);
  return view(env, id);
}

/** The approved, current version of a stage, or why there is none. */
async function approvedContent<T>(env: Env, d: DraftRow, kind: Kind): Promise<{ id: string; content: T }> {
  const vs = await versions(env, d.id);
  const byId = new Map(vs.map((v) => [v.id, v]));
  const a = d[APPROVED[kind]];
  if (!a) throw new RegistryError(`approve a ${kind} first`);
  const why = staleness(d, byId, byId.get(a)!);
  if (why) throw new RegistryError(`the approved ${kind} is stale (${STALE_TEXT[why]}); approve a current one first`);
  return { id: a, content: JSON.parse(byId.get(a)!.content) as T };
}

/** Generate the next versions of a stage with the draft's own artifact. */
export async function generate(
  env: Env,
  llm: Provider,
  id: string,
  kind: Kind,
  opts: { note?: string; candidates?: number },
  actor: string | null,
) {
  const d = await row(env, id);
  const brief = JSON.parse(d.brief) as Brief;
  const options = promptOptions(JSON.parse(d.options) as Options);
  const engine = await registry.engineFor(env, d.artifact_id); // the draft's artifact, not the active one
  const note = typeof opts.note === "string" ? opts.note.slice(0, 2000) : undefined;

  let prompt: StagePrompt;
  let basedOn: string | null = null;
  const hints: LLMRequest["hints"] = { theme: brief.theme, keyPoints: brief.key_points, targetLength: brief.target_length };
  if (kind === "plan") {
    const n = opts.candidates ?? PLAN_CANDIDATES;
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new RegistryError("candidates must be 1-5", 400);
    const rejected = (await versions(env, id)).filter((v) => v.kind === "plan" && v.status === "rejected" && v.brief_rev === d.brief_rev);
    const rounds = (await env.DB.prepare("SELECT COUNT(*) AS n FROM generations WHERE draft_id = ? AND kind = 'plan'").bind(id).first<{ n: number }>())!.n;
    prompt = planStagePrompt(engine, brief, { ...options, candidates: n, rejected: rejected.map((v) => (JSON.parse(v.content) as Plan).title), note });
    Object.assign(hints, { candidates: n, round: rounds + 1 });
  } else if (kind === "outline") {
    const plan = await approvedContent<Plan>(env, d, "plan");
    basedOn = plan.id;
    prompt = outlineStagePrompt(engine, brief, plan.content, { ...options, note });
    hints.plan = plan.content;
  } else {
    const outline = await approvedContent<Outline>(env, d, "outline");
    const plan = await approvedContent<Plan>(env, d, "plan");
    basedOn = outline.id;
    prompt = bodyStagePrompt(engine, brief, plan.content, outline.content, { ...options, note });
    Object.assign(hints, { plan: plan.content, outline: outline.content });
  }

  const genId = ulid("gen");
  const refs = prompt.references.map((r) => ({ id: r.article.id, title: r.article.title, role: r.role, aspects: r.aspects }));
  const inputHash = await sha256(JSON.stringify({ model: llm.model, v: prompt.promptVersion, s: prompt.system, u: prompt.user, j: prompt.schema }));
  const record = (out: { output?: string; error?: string; res?: Awaited<ReturnType<Provider["complete"]>>; ms: number }) =>
    env.DB.prepare(
      "INSERT INTO generations (id, draft_id, kind, artifact_id, provider, model, prompt_version, input_hash, refs, cluster, output," +
        " input_tokens, output_tokens, stop_reason, duration_ms, error, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      genId,
      id,
      kind,
      engine.artifactId,
      llm.name,
      out.res?.model ?? llm.model,
      prompt.promptVersion,
      inputHash,
      JSON.stringify(refs),
      prompt.cluster,
      out.output ?? null,
      out.res?.inputTokens ?? null,
      out.res?.outputTokens ?? null,
      out.res?.stopReason ?? null,
      out.ms,
      out.error ?? null,
      actor,
      now(),
    );

  const started = Date.now();
  let res;
  let contents: unknown[];
  try {
    res = await llm.complete({ kind, system: prompt.system, user: prompt.user, schema: prompt.schema, hints });
    contents = parse(kind, res.text);
  } catch (e) {
    await record({ error: (e as Error).message, res, output: res?.text, ms: Date.now() - started }).run();
    throw e;
  }
  const at = now();
  const versionIds = contents.map(() => ulid("dv"));
  await env.DB.batch([
    record({ res, output: res.text, ms: Date.now() - started }),
    ...contents.map((c, i) =>
      env.DB.prepare(
        "INSERT INTO draft_versions (id, draft_id, kind, status, content, brief_rev, based_on, parent_id, generation_id, actor, created_at)" +
          " VALUES (?, ?, ?, 'proposed', ?, ?, ?, NULL, ?, ?, ?)",
      ).bind(versionIds[i], id, kind, JSON.stringify(c), d.brief_rev, basedOn, genId, actor, at),
    ),
    event(env, id, "generate", null, actor, `${kind}: ${genId}`),
    env.DB.prepare("UPDATE drafts SET updated_at = ? WHERE id = ?").bind(at, id),
  ]);
  return { generation_id: genId, version_ids: versionIds, draft: await view(env, id) };
}

export class ParseError extends Error {}

/** The model's answer as checked contents (plans: one per candidate). */
function parse(kind: Kind, text: string): unknown[] {
  if (kind === "body") return [checkBody({ markdown: text })];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ParseError(`the model's ${kind} is not JSON`);
  }
  try {
    if (kind === "outline") return [checkOutline(data, false)]; // only the author attaches references
    const cands = (data as { candidates?: unknown[] }).candidates;
    if (!Array.isArray(cands) || !cands.length) throw new Error("no candidates");
    return cands.map(checkPlan);
  } catch (e) {
    throw new ParseError(`the model's ${kind} does not fit: ${(e as Error).message}`);
  }
}

async function version(env: Env, draftId: string, vid: string): Promise<VersionRow> {
  const v = await env.DB.prepare("SELECT * FROM draft_versions WHERE id = ? AND draft_id = ?").bind(vid, draftId).first<VersionRow>();
  if (!v) throw new RegistryError(`no version ${vid} in draft ${draftId}`, 404);
  return v;
}

export const MAX_INSTRUCTION = 2000;

/**
 * Rewrite part of a body: blocks [start, end) of version `vid`, by the author's instruction
 * (Phase 6). The model writes only that part; the rest is copied from `vid` unchanged, so text
 * outside the range cannot change. The result is a new proposed body version made from `vid`
 * (parent_id), with the same upstream; the instruction and the range go in the draft's events.
 */
export async function revise(
  env: Env,
  llm: Provider,
  id: string,
  vid: string,
  input: { start?: unknown; end?: unknown; instruction?: unknown },
  actor: string | null,
) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  if (v.kind !== "body") throw new RegistryError("only a body is revised in parts", 400);
  const blocks = splitBlocks((JSON.parse(v.content) as { markdown: string }).markdown);
  const start = Number(input.start);
  const end = Number(input.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > blocks.length) {
    throw new RegistryError(`start and end must pick blocks: 0 <= start < end <= ${blocks.length}`, 400);
  }
  const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
  if (!instruction) throw new RegistryError("an instruction is needed", 400);
  const locked = await lockedKeys(env, id);
  const hit = blocks.slice(start, end).findIndex((b) => locked.has(blockKey(b)));
  if (hit >= 0) throw new RegistryError(`block ${start + hit} is locked; unlock it or pick a range without it`, 409);
  if (instruction.length > MAX_INSTRUCTION) throw new RegistryError(`the instruction is longer than ${MAX_INSTRUCTION} characters`, 400);

  const brief = JSON.parse(d.brief) as Brief;
  const engine = await registry.engineFor(env, d.artifact_id);
  const prompt = reviseStagePrompt(engine, brief, blocks, start, end, instruction, promptOptions(JSON.parse(d.options) as Options));
  const hints = { target: blocks.slice(start, end).join("\n\n"), instruction };
  const { genId, record } = await recorder(env, llm, id, "revise", engine.artifactId, prompt, actor);
  const started = Date.now();
  let res;
  let replacement: string;
  try {
    res = await llm.complete({ kind: "revise", system: prompt.system, user: prompt.user, schema: null, hints });
    replacement = res.text.replace(/<\/?target>/g, "").trim();
    if (!replacement) throw new ParseError("the model's revision is empty");
  } catch (e) {
    await record({ error: (e as Error).message, res, output: res?.text, ms: Date.now() - started }).run();
    throw e;
  }
  const content = checkBody({ markdown: joinBlocks(spliceBlocks(blocks, start, end, replacement)) });
  const nid = ulid("dv");
  const at = now();
  await env.DB.batch([
    record({ res, output: res.text, ms: Date.now() - started }),
    env.DB.prepare(
      "INSERT INTO draft_versions (id, draft_id, kind, status, content, brief_rev, based_on, parent_id, generation_id, actor, created_at)" +
        " VALUES (?, ?, 'body', 'proposed', ?, ?, ?, ?, ?, ?, ?)",
    ).bind(nid, id, JSON.stringify(content), d.brief_rev, v.based_on, v.id, genId, actor, at),
    event(env, id, "revise", nid, actor, JSON.stringify({ from: v.id, start, end, instruction })),
    env.DB.prepare("UPDATE drafts SET updated_at = ? WHERE id = ?").bind(at, id),
  ]);
  return { version_id: nid, generation_id: genId, draft: await view(env, id) };
}

/** The facts in a body version and where each is backed: the brief, the author's past
 * articles in the draft's artifact, or neither (要確認). packages/writing-engine/facts.ts. */
export async function facts(env: Env, id: string, vid: string) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  if (v.kind !== "body") throw new RegistryError("facts are checked in a body", 400);
  const engine = await registry.engineFor(env, d.artifact_id);
  const brief = JSON.parse(d.brief) as Brief;
  const markdown = (JSON.parse(v.content) as { markdown: string }).markdown;
  const found = checkFacts(markdown, brief, engine.corpus, engine.common);
  return { version: FACTS_VERSION, artifact_id: engine.artifactId, facts: found, links: checkLinks(markdown, engine.corpus) };
}

/** The author's edit: a new version made from `vid`, for the current brief. */
export async function edit(env: Env, id: string, vid: string, content: unknown, actor: string | null) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  let checked;
  try {
    checked = CHECK[v.kind](content);
    if (v.kind === "outline") {
      // the sections' articles must be in the draft's artifact
      const engine = await registry.engineFor(env, d.artifact_id);
      for (const [aid] of outlineRefs(checked as Outline)) {
        if (!engine.corpus.some((a) => a.id === aid)) throw new Error(`article ${aid} is not in the draft's artifact`);
      }
    }
  } catch (e) {
    if (e instanceof RegistryError) throw e;
    throw new RegistryError((e as Error).message, 400);
  }
  // an edit keeps what it was made from; to build on a newer plan, generate again
  const nid = ulid("dv");
  const at = now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO draft_versions (id, draft_id, kind, status, content, brief_rev, based_on, parent_id, generation_id, actor, created_at)" +
        " VALUES (?, ?, ?, 'proposed', ?, ?, ?, ?, NULL, ?, ?)",
    ).bind(nid, id, v.kind, JSON.stringify(checked), d.brief_rev, v.based_on, v.id, actor, at),
    event(env, id, "edit", nid, actor),
    env.DB.prepare("UPDATE drafts SET updated_at = ? WHERE id = ?").bind(at, id),
  ]);
  return { version_id: nid, draft: await view(env, id) };
}

/**
 * Move blocks [start, end) of body version `vid` to sit before block `to` (ROADMAP Phase 6): a
 * new version made from `vid`, like an edit, with the same text in another order. The blocks
 * keep their IDs, and locks (by text) stay.
 */
export async function move(env: Env, id: string, vid: string, input: { start?: unknown; end?: unknown; to?: unknown }, actor: string | null) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  if (v.kind !== "body") throw new RegistryError("only body blocks are moved", 400);
  const blocks = splitBlocks((JSON.parse(v.content) as { markdown: string }).markdown);
  const [start, end, to] = [input.start, input.end, input.to].map(Number);
  if (![start, end, to].every(Number.isInteger) || start < 0 || end <= start || end > blocks.length) {
    throw new RegistryError(`start and end must pick blocks: 0 <= start < end <= ${blocks.length}`, 400);
  }
  if (to < 0 || to > blocks.length || (to >= start && to <= end)) {
    throw new RegistryError(`to must be a place outside the blocks moved: 0..${start - 1} or ${end + 1}..${blocks.length}`, 400);
  }
  const content = checkBody({ markdown: joinBlocks(moveBlocks(blocks, start, end, to)) });
  const nid = ulid("dv");
  const at = now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO draft_versions (id, draft_id, kind, status, content, brief_rev, based_on, parent_id, generation_id, actor, created_at)" +
        " VALUES (?, ?, 'body', 'proposed', ?, ?, ?, ?, NULL, ?, ?)",
    ).bind(nid, id, JSON.stringify(content), d.brief_rev, v.based_on, v.id, actor, at),
    event(env, id, "move", nid, actor, JSON.stringify({ from: v.id, start, end, to })),
    env.DB.prepare("UPDATE drafts SET updated_at = ? WHERE id = ?").bind(at, id),
  ]);
  return { version_id: nid, draft: await view(env, id) };
}

/** Approve a version: it becomes the one the next stage is built from. Only current ones. */
export async function approve(env: Env, id: string, vid: string, actor: string | null, note: string | null = null) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  if (v.status === "rejected") throw new RegistryError(`${vid} was rejected; edit it to make a new version`);
  const byId = new Map((await versions(env, id)).map((x) => [x.id, x]));
  const why = staleness(d, byId, v);
  if (why) throw new RegistryError(`${vid} is stale (${STALE_TEXT[why]})`);
  const col = APPROVED[v.kind];
  // only if nothing moved since we read it, so a concurrent change is not lost
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE drafts SET ${col} = ?, updated_at = ? WHERE id = ? AND brief_rev = ? AND ${col} IS ?`).bind(
      vid,
      now(),
      id,
      d.brief_rev,
      d[col],
    ),
    event(env, id, "approve", vid, actor, note),
  ]);
  if (!res[0].meta.changes) throw new RegistryError("the draft changed meanwhile; reload and try again");
  return view(env, id);
}

/** The note on an approval the batch mode made: the author did not pick it. */
export const AUTO_APPROVAL = JSON.stringify({ auto: true });

/**
 * 一括生成 (Phase 9): from where the draft is, generate the plan (one candidate), the outline and
 * the body, approving each as it comes, and stop before proofreading. Asked for by the author, so
 * the approvals are theirs, but marked as automatic. A stage with proposals the author has not
 * decided on is left to them. If a step fails, what was done stays; running again goes on.
 */
export async function run(env: Env, llm: Provider, id: string, actor: string | null) {
  const steps: { kind: Kind; generation_id: string; version_id: string }[] = [];
  for (;;) {
    const v = await view(env, id);
    if (v.stage !== "plan" && v.stage !== "outline" && v.stage !== "body") return { steps, draft: v };
    const kind: Kind = v.stage;
    if (!steps.length && v.versions.some((x) => x.kind === kind && x.status === "proposed" && !x.stale && !x.approved)) {
      throw new RegistryError(`decide on the ${kind} proposals first: approve or reject them`, 409);
    }
    if (steps.some((s) => s.kind === kind)) throw new Error(`the ${kind} did not become current`); // never loop
    const g = await generate(env, llm, id, kind, kind === "plan" ? { candidates: 1 } : {}, actor);
    await approve(env, id, g.version_ids[0], actor, AUTO_APPROVAL);
    steps.push({ kind, generation_id: g.generation_id, version_id: g.version_ids[0] });
  }
}

export async function reject(env: Env, id: string, vid: string, actor: string | null, note: string | null = null) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  if (d[APPROVED[v.kind]] === vid) throw new RegistryError(`${vid} is the approved ${v.kind}; approve another first`);
  await env.DB.batch([
    env.DB.prepare("UPDATE draft_versions SET status = 'rejected' WHERE id = ?").bind(vid),
    event(env, id, "reject", vid, actor, note),
    env.DB.prepare("UPDATE drafts SET updated_at = ? WHERE id = ?").bind(now(), id),
  ]);
  return view(env, id);
}

/**
 * Undo a change (Phase 6): the version it was made from becomes the approved one again, and this
 * one is rejected, so it counts as a change not kept. Only for the approved version, made by a
 * partial revision or an edit of another version.
 */
export async function undo(env: Env, id: string, vid: string, actor: string | null) {
  const d = await row(env, id);
  const v = await version(env, id, vid);
  const col = APPROVED[v.kind];
  if (d[col] !== vid) throw new RegistryError(`${vid} is not the approved ${v.kind}`, 409);
  if (!v.parent_id) throw new RegistryError(`${vid} was not made from another version`, 409);
  const p = await version(env, id, v.parent_id);
  if (p.status === "rejected") throw new RegistryError(`${p.id} was rejected`, 409);
  const byId = new Map((await versions(env, id)).map((x) => [x.id, x]));
  const why = staleness(d, byId, p);
  if (why) throw new RegistryError(`${p.id} is stale (${STALE_TEXT[why]})`, 409);
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE drafts SET ${col} = ?, updated_at = ? WHERE id = ? AND brief_rev = ? AND ${col} = ?`).bind(p.id, now(), id, d.brief_rev, vid),
    env.DB.prepare("UPDATE draft_versions SET status = 'rejected' WHERE id = ?").bind(vid),
    event(env, id, "undo", vid, actor, p.id),
  ]);
  if (!res[0].meta.changes) throw new RegistryError("the draft changed meanwhile; reload and try again");
  return view(env, id);
}

/** Delete a draft and everything made for it (SPEC §6: a way to delete personal data). */
export async function remove(env: Env, id: string) {
  await row(env, id);
  await env.DB.batch([
    // learning forgets it: earlier snapshots lose their text, and a delete row tells the local side
    env.DB.prepare("UPDATE feedback_log SET payload = NULL WHERE draft_id = ?").bind(id),
    env.DB.prepare(
      "INSERT INTO feedback_log (id, draft_id, type, created_at) SELECT ?, ?, 'delete', ? WHERE EXISTS (SELECT 1 FROM feedback_log WHERE draft_id = ?)",
    ).bind(ulid("fe"), id, now(), id),
    env.DB.prepare("DELETE FROM draft_events WHERE draft_id = ?").bind(id),
    env.DB.prepare("DELETE FROM draft_locks WHERE draft_id = ?").bind(id),
    env.DB.prepare("DELETE FROM generations WHERE draft_id = ?").bind(id),
    env.DB.prepare("DELETE FROM draft_versions WHERE draft_id = ?").bind(id),
    env.DB.prepare("DELETE FROM drafts WHERE id = ?").bind(id),
  ]);
}

// -- locks (Phase 6) ----------------------------------------------------------------------------

async function lockedKeys(env: Env, id: string): Promise<Set<string>> {
  const r = await env.DB.prepare("SELECT block_key FROM draft_locks WHERE draft_id = ?").bind(id).all<{ block_key: string }>();
  return new Set(r.results.map((x) => x.block_key));
}

const lockedIn = (markdown: string, keys: Set<string>) =>
  splitBlocks(markdown).flatMap((b, i) => (keys.has(blockKey(b)) ? [i] : []));

/** Lock or unlock block `block` of body version `vid` against AI revision. */
export async function setLock(env: Env, id: string, vid: string, input: { block?: unknown; locked?: unknown }, actor: string | null) {
  const v = await version(env, id, vid);
  if (v.kind !== "body") throw new RegistryError("only body blocks are locked", 400);
  const blocks = splitBlocks((JSON.parse(v.content) as { markdown: string }).markdown);
  const i = Number(input.block);
  if (!Number.isInteger(i) || i < 0 || i >= blocks.length) throw new RegistryError(`block must be 0..${blocks.length - 1}`, 400);
  if (typeof input.locked !== "boolean") throw new RegistryError("locked must be true or false", 400);
  const key = blockKey(blocks[i]);
  await env.DB.batch([
    input.locked
      ? env.DB.prepare("INSERT OR IGNORE INTO draft_locks (draft_id, block_key, actor, created_at) VALUES (?, ?, ?, ?)").bind(id, key, actor, now())
      : env.DB.prepare("DELETE FROM draft_locks WHERE draft_id = ? AND block_key = ?").bind(id, key),
    event(env, id, input.locked ? "lock" : "unlock", vid, actor, JSON.stringify({ block: i, key })),
    env.DB.prepare("UPDATE drafts SET updated_at = ? WHERE id = ?").bind(now(), id),
  ]);
  return view(env, id);
}

// -- optimistic concurrency, 完成, feedback (Phase 6) ---------------------------------------------

/** Refuse a write made from a stale view: `seen` is the draft's updated_at the client loaded. */
export async function checkSeen(env: Env, id: string, seen: string) {
  const d = await env.DB.prepare("SELECT updated_at FROM drafts WHERE id = ?").bind(id).first<{ updated_at: string }>();
  if (d && d.updated_at !== seen) {
    throw new RegistryError("this draft was changed after you loaded it (another tab or person); reload and try again", 409);
  }
}

/** Finish the article with the current approved body. */
export async function complete(env: Env, id: string, actor: string | null) {
  const v = await view(env, id);
  if (v.stage !== "proofread" && v.stage !== "done") throw new RegistryError("approve a body that is up to date first", 409);
  const body = v.approved.body!;
  const at = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET completed_body_id = ?, completed_at = ?, updated_at = ? WHERE id = ?").bind(body, at, at, id),
    event(env, id, "complete", body, actor),
  ]);
  const snapshot = await feedback(env, id);
  await env.DB.prepare("INSERT INTO feedback_log (id, draft_id, type, payload, created_at) VALUES (?, ?, 'complete', ?, ?)")
    .bind(ulid("fe"), id, JSON.stringify(snapshot), now())
    .run();
  return view(env, id);
}

/** Take the completion back: learning stops using this draft until it is completed again. */
export async function uncomplete(env: Env, id: string, actor: string | null) {
  const d = await row(env, id);
  if (!d.completed_body_id) throw new RegistryError("this draft is not completed", 409);
  const at = now();
  await env.DB.batch([
    // the rating was of the finished article: a new completion is rated afresh
    env.DB.prepare("UPDATE drafts SET completed_body_id = NULL, completed_at = NULL, rating = NULL, rating_note = NULL, rated_at = NULL, updated_at = ? WHERE id = ?").bind(at, id),
    event(env, id, "uncomplete", d.completed_body_id, actor),
    env.DB.prepare("INSERT INTO feedback_log (id, draft_id, type, created_at) VALUES (?, ?, 'uncomplete', ?)").bind(ulid("fe"), id, at),
  ]);
  return view(env, id);
}

/** Keep a draft out of learning (or let it back in). */
export async function setLearning(env: Env, id: string, input: { include?: unknown }, actor: string | null) {
  await row(env, id);
  if (typeof input.include !== "boolean") throw new RegistryError("include must be true or false", 400);
  const at = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET learning_excluded = ?, updated_at = ? WHERE id = ?").bind(input.include ? 0 : 1, at, id),
    event(env, id, input.include ? "include" : "exclude", null, actor),
    env.DB.prepare("INSERT INTO feedback_log (id, draft_id, type, created_at) VALUES (?, ?, ?, ?)").bind(ulid("fe"), id, input.include ? "include" : "exclude", at),
  ]);
  return view(env, id);
}

export const MAX_RATING_NOTE = 500;

/**
 * 「本人らしさ」: how much the finished article reads like the author, 1–5 (null takes the rating
 * back). Only a completed article is rated: the rating is of what was published.
 */
export async function setRating(env: Env, id: string, input: { score?: unknown; note?: unknown }, actor: string | null) {
  const d = await row(env, id);
  if (!d.completed_body_id) throw new RegistryError("complete the article before rating it", 409);
  const score = input.score;
  if (score !== null && !(Number.isInteger(score) && (score as number) >= 1 && (score as number) <= 5)) {
    throw new RegistryError("score must be an integer from 1 to 5, or null", 400);
  }
  if (input.note != null && typeof input.note !== "string") throw new RegistryError("note must be a string", 400);
  const note = score === null ? null : ((input.note as string | undefined) ?? "").trim().slice(0, MAX_RATING_NOTE) || null;
  const at = now();
  const payload = score === null ? null : JSON.stringify({ score, note, artifact_id: d.artifact_id, body: d.completed_body_id });
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET rating = ?, rating_note = ?, rated_at = ?, updated_at = ? WHERE id = ?").bind(score, note, score === null ? null : at, at, id),
    event(env, id, score === null ? "unrate" : "rate", null, actor, payload),
    env.DB.prepare("INSERT INTO feedback_log (id, draft_id, type, payload, created_at) VALUES (?, ?, 'rate', ?, ?)").bind(ulid("fe"), id, payload, at),
  ]);
  return view(env, id);
}

/**
 * 題材の難しさ: how hard the subject was, 1 (familiar) to 3 (hard), as the author judges it; null
 * takes it back. Any draft may have it: it is of the subject, so it stays when un-completed.
 */
export async function setDifficulty(env: Env, id: string, input: { difficulty?: unknown }, actor: string | null) {
  await row(env, id);
  const x = input.difficulty;
  if (x !== null && !(Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 3)) {
    throw new RegistryError("difficulty must be 1, 2 or 3, or null", 400);
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET difficulty = ?, updated_at = ? WHERE id = ?").bind(x, now(), id),
    event(env, id, "difficulty", null, actor, JSON.stringify({ difficulty: x })),
  ]);
  return view(env, id);
}

/** 本人らしさ of completed articles, per artifact they were written with. */
export async function ratings(env: Env) {
  const rows = await env.DB.prepare(
    "SELECT artifact_id, rating FROM drafts WHERE completed_body_id IS NOT NULL AND rating IS NOT NULL",
  ).all<{ artifact_id: string; rating: number }>();
  const by = new Map<string, number[]>();
  for (const r of rows.results) by.set(r.artifact_id, [...(by.get(r.artifact_id) ?? []), r.rating]);
  const out: Record<string, { n: number; mean: number; counts: number[] }> = {};
  for (const [k, xs] of by) {
    const counts = [1, 2, 3, 4, 5].map((s) => xs.filter((x) => x === s).length);
    out[k] = { n: xs.length, mean: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100, counts };
  }
  return out;
}

export const FEEDBACK_VERSION = "feedback-1";

/**
 * Everything the author did on a draft, for learning (Phase 7): the brief, every version with
 * where it came from (generation, edit, partial revision and its instruction), the approvals and
 * rejections in order, the generations with their outputs, and the finished body.
 */
export async function feedback(env: Env, id: string) {
  const v = await view(env, id);
  const events = await env.DB.prepare("SELECT action, version_id, actor, note, created_at FROM draft_events WHERE draft_id = ? ORDER BY created_at, rowid")
    .bind(id)
    .all<Record<string, unknown>>();
  const gens = await env.DB.prepare("SELECT id, kind, prompt_version, model, cluster, output, error, created_at FROM generations WHERE draft_id = ? ORDER BY created_at, id")
    .bind(id)
    .all<Record<string, unknown>>();
  const finished = v.completed ? v.versions.find((x) => x.id === v.completed!.body) : null;
  return {
    format: FEEDBACK_VERSION,
    draft_id: v.id,
    artifact_id: v.artifact_id,
    brief: v.brief,
    options: v.options,
    completed: v.completed,
    stage: v.stage,
    title: v.title,
    final_markdown: finished ? (finished.content as { markdown: string }).markdown : null,
    learning_excluded: v.learning_excluded,
    rating: v.rating,
    difficulty: v.difficulty,
    metrics: draftMetrics(v as unknown as Parameters<typeof draftMetrics>[0]),
    versions: v.versions.map(({ approved, stale, ...x }) => ({ ...x, approved, stale })),
    events: events.results.map((e) => ({ ...e, note: parseNote(e.note as string | null) })),
    generations: gens.results,
  };
}

const parseNote = (n: string | null) => {
  if (n == null) return null;
  try {
    return JSON.parse(n);
  } catch {
    return n;
  }
};

type Completion = Awaited<ReturnType<Provider["complete"]>>;

/** A row of `generations` for one model call, to insert once the call ends (or fails). */
async function recorder(env: Env, llm: Provider, id: string, kind: string, artifactId: string, prompt: StagePrompt, actor: string | null) {
  const genId = ulid("gen");
  const refs = prompt.references.map((r) => ({ id: r.article.id, title: r.article.title, role: r.role, aspects: r.aspects }));
  const inputHash = await sha256(JSON.stringify({ model: llm.model, v: prompt.promptVersion, s: prompt.system, u: prompt.user }));
  const record = (out: { output?: string; error?: string; res?: Completion; ms: number }) =>
    env.DB.prepare(
      "INSERT INTO generations (id, draft_id, kind, artifact_id, provider, model, prompt_version, input_hash, refs, cluster, output," +
        " input_tokens, output_tokens, stop_reason, duration_ms, error, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      genId, id, kind, artifactId, llm.name, out.res?.model ?? llm.model, prompt.promptVersion, inputHash, JSON.stringify(refs),
      prompt.cluster, out.output ?? null, out.res?.inputTokens ?? null, out.res?.outputTokens ?? null, out.res?.stopReason ?? null,
      out.ms, out.error ?? null, actor, now(),
    );
  return { genId, record };
}

// -- title (Phase 6) ----------------------------------------------------------------------------

export const MAX_TITLE = 200;

/** Title candidates for the approved body, in this author's way of titling. */
export async function suggestTitles(env: Env, llm: Provider, id: string, input: { instruction?: unknown }, actor: string | null) {
  const d = await row(env, id);
  const v = await view(env, id);
  if (v.stage !== "proofread" && v.stage !== "done") throw new RegistryError("approve a body that is up to date first", 409);
  const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
  if (instruction.length > MAX_INSTRUCTION) throw new RegistryError(`the instruction is longer than ${MAX_INSTRUCTION} characters`, 400);
  const markdown = (v.versions.find((x) => x.id === v.approved.body)!.content as { markdown: string }).markdown;
  const engine = await registry.engineFor(env, d.artifact_id);
  const prompt = titleStagePrompt(engine, JSON.parse(d.brief) as Brief, markdown, v.title ?? "", {
    ...promptOptions(JSON.parse(d.options) as Options),
    instruction,
  });
  const { genId, record } = await recorder(env, llm, id, "title", engine.artifactId, prompt, actor);
  const started = Date.now();
  let res: Completion | undefined;
  let titles: string[];
  try {
    res = await llm.complete({ kind: "title", system: prompt.system, user: prompt.user, schema: prompt.schema, hints: { theme: v.brief.theme, instruction } });
    let data: { titles?: unknown };
    try {
      data = JSON.parse(res.text);
    } catch {
      throw new ParseError("the model's titles are not JSON");
    }
    titles = [...new Set((Array.isArray(data.titles) ? data.titles : []).filter((t): t is string => typeof t === "string").map((t) => t.trim()).filter((t) => t && t.length <= MAX_TITLE))];
    if (!titles.length) throw new ParseError("the model gave no titles");
  } catch (e) {
    await record({ error: (e as Error).message, res, output: res?.text, ms: Date.now() - started }).run();
    throw e;
  }
  await record({ res, output: res.text, ms: Date.now() - started }).run();
  return { generation_id: genId, titles };
}

/** Set the article's title (null: back to the approved plan's). */
export async function setTitle(env: Env, id: string, input: { title?: unknown; generation_id?: unknown }, actor: string | null) {
  const before = await view(env, id);
  const title = input.title === null ? null : typeof input.title === "string" ? input.title.trim() : undefined;
  if (title === undefined || title === "") throw new RegistryError("title must be a non-empty string, or null", 400);
  if (title && title.length > MAX_TITLE) throw new RegistryError(`the title is longer than ${MAX_TITLE} characters`, 400);
  const from = typeof input.generation_id === "string" ? input.generation_id : null; // picked from these candidates
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET title = ?, updated_at = ? WHERE id = ?").bind(title, now(), id),
    event(env, id, "title", null, actor, JSON.stringify({ from: before.title, to: title, generation_id: from })),
  ]);
  return view(env, id);
}

// -- consistency after a partial revision (Phase 6) ---------------------------------------------

const ISSUE_KINDS = new Set(["contradiction", "duplicate", "gap"]);

/**
 * Where a partial revision may now disagree with the rest of the body: for body version `vid`,
 * blocks [start, end) changed (by default, the range its revision rewrote). Only suggestions:
 * nothing is changed; the author applies one as a partial revision if they want it.
 */
export async function consistency(env: Env, llm: Provider, id: string, vid: string, input: { start?: unknown; end?: unknown }, actor: string | null) {
  const d = await row(env, id);
  const v = await view(env, id);
  const ver = v.versions.find((x) => x.id === vid);
  if (!ver) throw new RegistryError(`no version ${vid} in draft ${id}`, 404);
  if (ver.kind !== "body") throw new RegistryError("only a body is checked", 400);
  const blocks = splitBlocks((ver.content as { markdown: string }).markdown);
  let start: number, end: number;
  if (input.start !== undefined || input.end !== undefined) {
    start = Number(input.start);
    end = Number(input.end);
  } else if (ver.revision) {
    // the rewritten range in this version: the replacement may have more or fewer blocks
    const parent = v.versions.find((x) => x.id === ver.revision!.from);
    const before = parent ? splitBlocks((parent.content as { markdown: string }).markdown).length : blocks.length;
    start = ver.revision.start;
    end = ver.revision.end + blocks.length - before;
  } else {
    throw new RegistryError("give start and end: this version is not a partial revision", 400);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > blocks.length) {
    throw new RegistryError(`start and end must pick blocks: 0 <= start < end <= ${blocks.length}`, 400);
  }
  const engine = await registry.engineFor(env, d.artifact_id);
  const prompt = consistencyStagePrompt(engine, JSON.parse(d.brief) as Brief, blocks, start, end, promptOptions(JSON.parse(d.options) as Options));
  const { genId, record } = await recorder(env, llm, id, "consistency", engine.artifactId, prompt, actor);
  const started = Date.now();
  let res: Completion | undefined;
  let issues: { block: number; kind: string; problem: string; suggestion: string; locked: boolean }[];
  try {
    res = await llm.complete({ kind: "consistency", system: prompt.system, user: prompt.user, schema: prompt.schema, hints: { blocks: blocks.length, start, end } });
    let data: { issues?: unknown };
    try {
      data = JSON.parse(res.text);
    } catch {
      throw new ParseError("the model's check is not JSON");
    }
    if (!Array.isArray(data.issues)) throw new ParseError("the model's check has no issues list");
    const locked = new Set(ver.locked_blocks);
    issues = data.issues
      .filter((x): x is { block: number; kind: string; problem: string; suggestion: string } => {
        const i = x as Record<string, unknown>;
        return Number.isInteger(i.block) && typeof i.problem === "string" && typeof i.suggestion === "string" && ISSUE_KINDS.has(i.kind as string);
      })
      // only the other blocks: the changed range is the author's own choice
      .filter((x) => x.block >= 0 && x.block < blocks.length && (x.block < start || x.block >= end))
      .map((x) => ({ block: x.block, kind: x.kind, problem: x.problem.trim(), suggestion: x.suggestion.trim(), locked: locked.has(x.block) }));
  } catch (e) {
    await record({ error: (e as Error).message, res, output: res?.text, ms: Date.now() - started }).run();
    throw e;
  }
  await record({ res, output: res.text, ms: Date.now() - started }).run();
  return { generation_id: genId, start, end, issues };
}

/** Proofreading burden per completed draft, the sync state and the active artifact (Phase 7-D). */
async function burden(env: Env, id: string) {
  const v = await view(env, id);
  const auto = await env.DB.prepare("SELECT COUNT(*) AS n FROM draft_events WHERE draft_id = ? AND action = 'approve' AND note = ?")
    .bind(id, AUTO_APPROVAL)
    .first<{ n: number }>();
  return {
    id,
    theme: v.brief.theme,
    // some stage was approved by the batch mode: its first adoption says nothing about the plan
    batch: (auto?.n ?? 0) > 0,
    title: v.title,
    artifact_id: v.artifact_id,
    completed_at: v.completed!.at,
    learning_excluded: v.learning_excluded,
    rating: v.rating?.score ?? null,
    difficulty: v.difficulty,
    mode: v.options.mode,
    metrics: draftMetrics(v as unknown as Parameters<typeof draftMetrics>[0]),
  };
}

export async function metrics(env: Env) {
  const done = await env.DB.prepare("SELECT id FROM drafts WHERE completed_body_id IS NOT NULL ORDER BY completed_at").all<{ id: string }>();
  const drafts: Awaited<ReturnType<typeof burden>>[] = [];
  for (const { id } of done.results) drafts.push(await burden(env, id));
  const a = await registry.active(env);
  const byLength = breakdown(drafts, (_, m) => lengthBand(m.body_chars));
  const byDifficulty = breakdown(drafts, (d) => (d.difficulty == null ? "none" : String(d.difficulty)));
  return {
    drafts,
    // the burden by length, by how hard the subject was, by writing mode and by the artifact
    by: {
      length: LENGTH_ORDER.flatMap((k) => byLength.filter((g) => g.key === k)),
      flow: breakdown(drafts, (d) => (d.batch ? "batch" : "staged")),
      difficulty: ["1", "2", "3", "none"].flatMap((k) => byDifficulty.filter((g) => g.key === k)),
      mode: breakdown(drafts, (d) => (d.mode == null ? "auto" : String(d.mode))),
      artifact: breakdown(drafts, (d) => d.artifact_id ?? "none"),
    },
    sync: await sync.status(env),
    active_artifact: a?.id ?? null,
  };
}
