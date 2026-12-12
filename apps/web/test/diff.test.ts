import { describe, expect, it } from "vitest";
import { diffBlocks, diffText } from "../../../packages/writing-engine/diff.ts";

describe("diff", () => {
  it("marks only the changed characters of a paragraph", () => {
    expect(diffText("以前ブログで五十肩の話を書いた。", "以前ブログで[五十肩の話](https://example.com)を書いた。")).toEqual([
      { t: "eq", v: "以前ブログで" },
      { t: "ins", v: "[" },
      { t: "eq", v: "五十肩の話" },
      { t: "ins", v: "](https://example.com)" },
      { t: "eq", v: "を書いた。" },
    ]);
    expect(diffText("use npm here", "use brew here")).toEqual([
      { t: "eq", v: "use " },
      { t: "del", v: "npm" },
      { t: "ins", v: "brew" },
      { t: "eq", v: " here" },
    ]);
  });

  it("aligns paragraphs: unchanged ones match, changed ones pair up, the rest are added or removed", () => {
    const ops = diffBlocks(["一", "二", "三", "四"], ["一", "二だ", "三", "五", "六"]);
    expect(ops.map((o) => o.t)).toEqual(["eq", "change", "eq", "change", "ins"]);
    expect(ops[1]).toMatchObject({ before: "二", after: "二だ", segs: [{ t: "eq", v: "二" }, { t: "ins", v: "だ" }] });
    expect(diffBlocks(["a", "b"], ["a"]).map((o) => o.t)).toEqual(["eq", "del"]);
  });
});
