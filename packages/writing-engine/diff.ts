// Differences between two versions of a body, for showing what a revision changed: blocks are
// aligned first (unchanged paragraphs match whole), then each changed pair is compared by tokens
// (an ASCII word or number, or one other character, so Japanese is compared by character).
//
// No Node APIs and only erasable TypeScript syntax, like engine.ts.

export type Seg = { t: "eq" | "del" | "ins"; v: string };
export type BlockOp =
  | { t: "eq"; text: string }
  | { t: "del"; text: string }
  | { t: "ins"; text: string }
  | { t: "change"; before: string; after: string; segs: Seg[] };

/** Longest common subsequence of two sequences, as aligned operations. */
function lcs<T>(a: T[], b: T[]): { t: "eq" | "del" | "ins"; a?: T; b?: T }[] {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out: { t: "eq" | "del" | "ins"; a?: T; b?: T }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push({ t: "eq", a: a[i++], b: b[j++] });
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) out.push({ t: "del", a: a[i++] });
    else out.push({ t: "ins", b: b[j++] });
  }
  while (i < n) out.push({ t: "del", a: a[i++] });
  while (j < m) out.push({ t: "ins", b: b[j++] });
  return out;
}

const tokens = (s: string) => s.match(/[A-Za-z0-9_]+|\s+|[\s\S]/gu) ?? [];
const MAX_CELLS = 4_000_000; // beyond this a pair is shown as replaced whole

/** Token differences inside one changed paragraph, with runs of the same kind joined. */
export function diffText(before: string, after: string): Seg[] {
  const a = tokens(before);
  const b = tokens(after);
  if (a.length * b.length > MAX_CELLS) {
    return [
      { t: "del", v: before },
      { t: "ins", v: after },
    ];
  }
  const segs: Seg[] = [];
  for (const op of lcs(a, b)) {
    const v = (op.t === "ins" ? op.b : op.a) as string;
    const last = segs[segs.length - 1];
    if (last && last.t === op.t) last.v += v;
    else segs.push({ t: op.t, v });
  }
  return segs;
}

/** Block differences: equal paragraphs, removed, added, and changed pairs with their tokens. */
export function diffBlocks(before: string[], after: string[]): BlockOp[] {
  const ops = lcs(before, after);
  const out: BlockOp[] = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].t === "eq") {
      out.push({ t: "eq", text: ops[k].a as string });
      k++;
      continue;
    }
    // a run of deletions and insertions: pair them in order as changes, the rest stays del / ins
    const dels: string[] = [];
    const inss: string[] = [];
    while (k < ops.length && ops[k].t !== "eq") {
      if (ops[k].t === "del") dels.push(ops[k].a as string);
      else inss.push(ops[k].b as string);
      k++;
    }
    const pairs = Math.min(dels.length, inss.length);
    for (let p = 0; p < pairs; p++) out.push({ t: "change", before: dels[p], after: inss[p], segs: diffText(dels[p], inss[p]) });
    for (const d of dels.slice(pairs)) out.push({ t: "del", text: d });
    for (const s of inss.slice(pairs)) out.push({ t: "ins", text: s });
  }
  return out;
}
