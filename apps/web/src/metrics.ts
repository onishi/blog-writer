// How much proofreading a finished draft took (ROADMAP Phase 7-D). Computed from the draft's
// versions when it is completed, so the numbers travel with the feedback snapshot.

interface V {
  id: string;
  kind: string;
  parent_id: string | null;
  generation_id: string | null;
  revision: unknown;
  content: unknown;
  created_at: string;
}

const MAX_CHARS = 6000; // longer texts are compared on their first MAX_CHARS characters

/** Levenshtein distance over code points divided by the longer length (0 = same, 1 = all new). */
export function editDistance(a: string, b: string): number {
  const x = [...a].slice(0, MAX_CHARS);
  const y = [...b].slice(0, MAX_CHARS);
  if (!x.length && !y.length) return 0;
  let prev = new Int32Array(y.length + 1).map((_, j) => j);
  let cur = new Int32Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[y.length] / Math.max(x.length, y.length);
}

const md = (v: V) => (v.content as { markdown: string }).markdown;

export function draftMetrics(view: {
  versions: V[];
  generations: { id: string; kind: string; created_at: string }[];
  approved: { plan: string | null; outline: string | null; body: string | null };
  completed: { body: string; at: string | null } | null;
  title_set: boolean;
}) {
  const byId = new Map(view.versions.map((v) => [v.id, v]));
  const final = view.completed ? byId.get(view.completed.body) : undefined;
  if (!final) return null;
  // the body the final one grew from: follow parent_id to the root
  const chain: V[] = [final];
  while (chain[chain.length - 1].parent_id && byId.has(chain[chain.length - 1].parent_id!)) chain.push(byId.get(chain[chain.length - 1].parent_id!)!);
  const root = chain[chain.length - 1];
  const firstGen = (kind: string) => view.generations.find((g) => g.kind === kind)?.id ?? null;
  const fromFirst = (vid: string | null, kind: string) => {
    const v = vid ? byId.get(vid) : undefined;
    return !!v && !v.parent_id && v.generation_id !== null && v.generation_id === firstGen(kind);
  };
  const revisions = view.versions.filter((v) => v.kind === "body" && v.revision);
  const inChain = new Set(chain.map((v) => v.id));
  const minutes = (Date.parse(view.completed!.at ?? "") - Date.parse(root.created_at)) / 60000;
  return {
    // how far the finished body is from what the model first wrote (0 when kept as written)
    edit_distance: root.generation_id ? Math.round(editDistance(md(root), md(final)) * 1000) / 1000 : null,
    body_chars: [...md(final)].length,
    proofread_minutes: Number.isFinite(minutes) ? Math.round(minutes) : null,
    steps: chain.length - 1, // edits and revisions between the first body and the finished one
    plan_first: fromFirst(view.approved.plan, "plan"),
    outline_first: fromFirst(view.approved.outline, "outline"),
    title_kept: !view.title_set,
    revisions: revisions.length,
    revisions_kept: revisions.filter((v) => inChain.has(v.id)).length,
  };
}

type DraftMetrics = NonNullable<ReturnType<typeof draftMetrics>>;
export interface Group {
  key: string;
  n: number;
  edit_distance: number | null; // mean
  proofread_minutes: number | null; // median
  revisions_kept: number | null; // kept / all, null when there were none
}

const LENGTHS: [number, string][] = [
  [1500, "〜1500字"],
  [4000, "1500〜4000字"],
  [Infinity, "4000字〜"],
];
export const LENGTH_ORDER = LENGTHS.map(([, k]) => k);
export const lengthBand = (chars: number) => LENGTHS.find(([max]) => chars < max)![1];

const round = (x: number) => Math.round(x * 1000) / 1000;

function summarize(key: string, ms: DraftMetrics[]): Group {
  const dist = ms.flatMap((m) => (m.edit_distance == null ? [] : [m.edit_distance]));
  const mins = ms.flatMap((m) => (m.proofread_minutes == null ? [] : [m.proofread_minutes])).sort((a, b) => a - b);
  const half = Math.floor(mins.length / 2);
  const revs = ms.reduce((a, m) => a + m.revisions, 0);
  return {
    key,
    n: ms.length,
    edit_distance: dist.length ? round(dist.reduce((a, b) => a + b, 0) / dist.length) : null,
    proofread_minutes: !mins.length ? null : mins.length % 2 ? mins[half] : (mins[half - 1] + mins[half]) / 2,
    revisions_kept: revs ? round(ms.reduce((a, m) => a + m.revisions_kept, 0) / revs) : null,
  };
}

/** The burden of finished drafts grouped by a key, in the order the keys first appear. */
export function breakdown<T extends { metrics: DraftMetrics | null }>(rows: T[], key: (r: T, m: DraftMetrics) => string): Group[] {
  const groups = new Map<string, DraftMetrics[]>();
  for (const r of rows) {
    if (!r.metrics) continue;
    const k = key(r, r.metrics);
    groups.set(k, [...(groups.get(k) ?? []), r.metrics]);
  }
  return [...groups].map(([k, ms]) => summarize(k, ms));
}
