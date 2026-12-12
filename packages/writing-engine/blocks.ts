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
