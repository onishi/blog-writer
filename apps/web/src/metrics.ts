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
