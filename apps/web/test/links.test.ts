import { describe, expect, it } from "vitest";
import { checkLinks } from "../../../packages/writing-engine/facts.ts";

const corpus = [
  { id: "art_1", title: "50歳になった", published_at: "2026-01-01", text: "", url: "https://blog.example.jp/entry/2026/01/01/000000" },
  { id: "art_2", title: "肩の話", published_at: "2025-01-01", text: "", url: "https://myblog.hatenablog.com/entry/2025/01/01/120000" },
];

describe("link check", () => {
  it("tells a real past article from another site and from a made-up link", () => {
    const md =
      "前に[肩の話](https://myblog.hatenablog.com/entry/2025/01/01/120000/)を書いた。[五十肩](https://ja.wikipedia.org/wiki/x)。" +
      "[作り話](https://example.com/entry/50th) と [ない記事](https://myblog.hatenablog.com/entry/2099/01/01/000000)。";
    const r = checkLinks(md, corpus);
    expect(r.map((l) => [l.label, l.source])).toEqual([
      ["肩の話", "past"],
      ["五十肩", "external"],
      ["作り話", "suspect"],
      ["ない記事", "suspect"],
    ]);
    expect(r[0].article).toEqual({ id: "art_2", title: "肩の話" });
  });

  it("finds bare URLs too", () => {
    expect(checkLinks("見て https://myblog.hatenablog.com/entry/2025/01/01/120000 ね", corpus)[0]).toMatchObject({ label: null, source: "past" });
  });
});
