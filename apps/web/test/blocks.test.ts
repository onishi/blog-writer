import { describe, expect, it } from "vitest";
import { blockAt, blockKey, joinBlocks, spliceBlocks, splitBlocks } from "../../../packages/writing-engine/blocks.ts";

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

  it("keys a block by its text", () => {
    expect(blockKey("桜の段落。")).toBe(blockKey(" 桜の段落。\n"));
    expect(blockKey("桜の段落。")).not.toBe(blockKey("梅の段落。"));
  });
});
