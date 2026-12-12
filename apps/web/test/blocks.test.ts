import { describe, expect, it } from "vitest";
import { blockAt, blockKey, chapterRange, joinBlocks, spliceBlocks, splitBlocks } from "../../../packages/writing-engine/blocks.ts";

describe("blocks", () => {
  it("splits at blank lines, keeps headings apart and code fences whole", () => {
    const md = "導入。\n## 見出し\n本文1。\n本文2。\n\n- a\n- b\n\n```\nx\n\ny\n```\n\n\n最後。";
    expect(splitBlocks(md)).toEqual(["導入。", "## 見出し", "本文1。\n本文2。", "- a\n- b", "```\nx\n\ny\n```", "最後。"]);
  });

  it("splices a range and leaves the other blocks as they were", () => {
    const b = splitBlocks("A\n\nB\n\nC\n\nD");
    expect(spliceBlocks(b, 1, 3, "X\n\nY\n\nZ")).toEqual(["A", "X", "Y", "Z", "D"]);
    expect(joinBlocks(spliceBlocks(b, 0, 1, "A2"))).toBe("A2\n\nB\n\nC\n\nD\n");
  });

  it("finds the block a position is in", () => {
    const md = "あいう\n\n## 見出し\n\nかきく";
    expect(blockAt(md, 1)).toBe(0);
    expect(blockAt(md, md.indexOf("見出し"))).toBe(1);
    expect(blockAt(md, md.indexOf("きく"))).toBe(2);
  });

  it("takes a chapter up to the next heading of the same or a higher level", () => {
    const b = ["前置き", "## 一", "a", "### 一の一", "b", "## 二", "c", "# 終", "d"];
    expect(chapterRange(b, 1)).toEqual([1, 5]);
    expect(chapterRange(b, 3)).toEqual([3, 5]);
    expect(chapterRange(b, 5)).toEqual([5, 7]);
    expect(chapterRange(b, 7)).toEqual([7, 9]);
    expect(chapterRange(b, 0)).toEqual([0, 1]);
  });

  it("keys a block by its text", () => {
    expect(blockKey("桜の段落。")).toBe(blockKey(" 桜の段落。\n"));
    expect(blockKey("桜の段落。")).not.toBe(blockKey("梅の段落。"));
  });
});

import { breakdown, editDistance, lengthBand } from "../src/metrics.ts";
describe("edit distance", () => {
  it("is 0 for the same text and grows with changes, by the longer length", () => {
    expect(editDistance("あいう", "あいう")).toBe(0);
    expect(editDistance("あいう", "あいえ")).toBeCloseTo(1 / 3);
    expect(editDistance("", "abc")).toBe(1);
    expect(editDistance("", "")).toBe(0);
  });
});

describe("burden breakdown", () => {
  const m = (edit_distance: number | null, proofread_minutes: number, revisions: number, revisions_kept: number) =>
    ({ edit_distance, proofread_minutes, revisions, revisions_kept, body_chars: 0, steps: 0, plan_first: true, outline_first: true, title_kept: true });
  it("groups by a key: mean distance, median minutes, kept revisions", () => {
    const rows = [
      { k: "a", metrics: m(0.1, 10, 2, 1) },
      { k: "b", metrics: m(0.5, 5, 0, 0) },
      { k: "a", metrics: m(0.3, 30, 2, 2) },
      { k: "a", metrics: m(null, 20, 0, 0) },
      { k: "c", metrics: null },
    ];
    expect(breakdown(rows, (r) => r.k)).toEqual([
      { key: "a", n: 3, edit_distance: 0.2, proofread_minutes: 20, revisions_kept: 0.75 },
      { key: "b", n: 1, edit_distance: 0.5, proofread_minutes: 5, revisions_kept: null },
    ]);
    expect([lengthBand(1499), lengthBand(1500), lengthBand(9999)]).toEqual(["〜1500字", "1500〜4000字", "4000字〜"]);
  });
});
