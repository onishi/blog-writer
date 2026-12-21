// A body as blocks (ROADMAP Phase 6): the units a partial revision targets. A block is a run of
// lines between blank lines (a heading, a paragraph, a list, a code fence kept whole).
//
// No Node APIs and only erasable TypeScript syntax, like engine.ts.

export function splitBlocks(markdown: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence = false;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && line.trim() === "") {
      if (cur.length) out.push(cur.join("\n"));
      cur = [];
      continue;
    }
    // a heading is a block of its own
    if (!fence && /^#{1,6}\s/.test(line) && cur.length) {
      out.push(cur.join("\n"));
      cur = [];
    }
    cur.push(line);
    if (!fence && /^#{1,6}\s/.test(line)) {
      out.push(cur.join("\n"));
      cur = [];
    }
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

export const joinBlocks = (blocks: string[]) => blocks.join("\n\n") + "\n";

/** The blocks with [start, end) replaced by `replacement` (itself split into blocks). */
export function spliceBlocks(blocks: string[], start: number, end: number, replacement: string): string[] {
  return [...blocks.slice(0, start), ...splitBlocks(replacement), ...blocks.slice(end)];
}

/** The block a position in the markdown (code points) falls in. */
/** The heading level of a block, 0 when it is not a heading. */
export const headingLevel = (block: string) => /^(#{1,6})\s/.exec(block)?.[1].length ?? 0;

/** A chapter: the heading at i and the blocks up to the next heading of the same or a higher level. */
export function chapterRange(blocks: string[], i: number): [number, number] {
  const level = headingLevel(blocks[i] ?? "");
  if (!level) return [i, i + 1];
  let end = i + 1;
  while (end < blocks.length && !(headingLevel(blocks[end]) && headingLevel(blocks[end]) <= level)) end++;
  return [i, end];
}

export function blockAt(markdown: string, at: number): number {
  const before = [...markdown].slice(0, at).join("");
  return Math.max(0, splitBlocks(before + "\u0000").length - 1);
}

/** A key for a block's text (FNV-1a over UTF-16, trimmed), the same in the Worker and the UI. */
export function blockKey(block: string): string {
  let h = 0x811c9dc5;
  const s = block.trim();
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `b${h.toString(16).padStart(8, "0")}${s.length.toString(36)}`;
}

/**
 * `items` with [start, end) moved to sit before index `to` of the original list. `to` is outside
 * the range (a move into itself is refused by the caller), so `to <= start` moves up and
 * `to >= end` moves down.
 */
export function moveBlocks<T>(items: T[], start: number, end: number, to: number): T[] {
  const range = items.slice(start, end);
  if (to <= start) return [...items.slice(0, to), ...range, ...items.slice(to, start), ...items.slice(end)];
  return [...items.slice(0, start), ...items.slice(end, to), ...range, ...items.slice(to)];
}

/**
 * Where ↑ (dir -1) or ↓ (dir 1) takes block i, as [start, end, to] for moveBlocks, or null at the
 * edge. A heading takes its chapter along and hops over the neighbouring chapter of the same
 * level; otherwise a move hops over one block (so a paragraph can move into the next chapter).
 */
export function moveTarget(blocks: string[], i: number, dir: -1 | 1): [number, number, number] | null {
  const [s, e] = chapterRange(blocks, i);
  const level = headingLevel(blocks[i] ?? "");
  if (dir < 0) {
    if (s === 0) return null;
    if (level) {
      let k = s - 1;
      while (k >= 0 && !(headingLevel(blocks[k]) && headingLevel(blocks[k]) <= level)) k--;
      if (k >= 0 && headingLevel(blocks[k]) === level) return [s, e, k];
    }
    return [s, e, s - 1];
  }
  if (e >= blocks.length) return null;
  if (level && headingLevel(blocks[e]) === level) return [s, e, chapterRange(blocks, e)[1]];
  return [s, e, e + 1];
}

/**
 * Stable IDs for the blocks of a version made from another (ROADMAP Phase 6): a block keeps the
 * ID of the block it came from. Same text first (so a moved block keeps its ID wherever it
 * went), then a changed block takes the free ID next to a kept neighbour (an edit in place).
 * The rest are new: `fresh(j)`.
 */
export function carryBlockIds(oldBlocks: string[], oldIds: string[], newBlocks: string[], fresh: (j: number) => string): string[] {
  const byText = new Map<string, number[]>();
  oldBlocks.forEach((b, i) => {
    const k = b.trim();
    byText.set(k, [...(byText.get(k) ?? []), i]);
  });
  const from: (number | null)[] = newBlocks.map(() => null);
  const used = new Set<number>();
  newBlocks.forEach((b, j) => {
    const q = byText.get(b.trim());
    if (q?.length) {
      from[j] = q.shift()!;
      used.add(from[j]!);
    }
  });
  const take = (j: number, i: number) => {
    if (i >= 0 && i < oldBlocks.length && !used.has(i)) {
      from[j] = i;
      used.add(i);
    }
  };
  for (let j = 0; j < newBlocks.length; j++) {
    if (from[j] == null) take(j, j === 0 ? 0 : from[j - 1] == null ? -1 : from[j - 1]! + 1);
  }
  for (let j = newBlocks.length - 1; j >= 0; j--) {
    if (from[j] == null && j + 1 < newBlocks.length && from[j + 1] != null) take(j, from[j + 1]! - 1);
  }
  return newBlocks.map((_, j) => (from[j] == null ? fresh(j) : oldIds[from[j]!]));
}
