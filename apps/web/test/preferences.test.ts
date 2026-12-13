import { describe, expect, it } from "vitest";
import { type Profile, preferenceLines } from "../../../packages/writing-engine/engine.ts";

// the same cases as learning/tests/test_feedback.py::test_scoped_preferences_in_the_profile_prompt
const prof = {
  current_era: "2022-2026",
  eras: ["2011-2019", "2022-2026"],
  clusters: [
    { index: 0, name: "技術" },
    { index: 1, name: "日記" },
  ],
  preferences: [
    { text: "全部", mode: null, era: null },
    { text: "技術だけ", mode: 0, era: null },
    { text: "昔だけ", mode: null, era: "2011-2019" },
    { text: "今の日記", mode: 1, era: "2022-2026" },
  ],
} as unknown as Profile;

describe("scoped preferences", () => {
  it("apply by writing mode and era, and name the mode when the writer picks it", () => {
    expect(preferenceLines(prof, 0)).toEqual(["- 全部", "- 技術だけ"]);
    expect(preferenceLines(prof, 1)).toEqual(["- 全部", "- 今の日記"]);
    expect(preferenceLines(prof, null)).toEqual(["- 全部", "- （「技術」で書くとき）技術だけ", "- （「日記」で書くとき）今の日記"]);
    expect(preferenceLines(prof, 0, [2012, 2014])).toEqual(["- 全部", "- 技術だけ", "- 昔だけ"]);
  });
});
