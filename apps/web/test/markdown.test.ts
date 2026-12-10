import { describe, expect, it } from "vitest";
import { parseBlock, parseInline } from "../ui/markdown.ts";

describe("markdown preview", () => {
  it("reads blocks", () => {
    expect(parseBlock("## 見出し")).toEqual({ t: "heading", level: 2, c: [{ t: "text", v: "見出し" }] });
    expect(parseBlock("- a\n- b\n  続き")).toMatchObject({ t: "list", ordered: false, items: [[{ v: "a" }], [{ v: "b" }, { t: "br" }, { v: "続き" }]] });
    expect(parseBlock("1. a\n2. b")).toMatchObject({ t: "list", ordered: true });
    expect(parseBlock("> 引用\n> 二行")).toMatchObject({ t: "quote" });
    expect(parseBlock("```js\nx\n\ny\n```")).toEqual({ t: "code", v: "x\n\ny" });
    expect(parseBlock("---")).toEqual({ t: "hr" });
    expect(parseBlock("一行目\n二行目")).toEqual({ t: "para", c: [{ t: "text", v: "一行目" }, { t: "br" }, { t: "text", v: "二行目" }] });
  });

  it("reads inline marks and keeps only http(s) links", () => {
    expect(parseInline("**太字**と*斜体*と`code`")).toEqual([
      { t: "strong", c: [{ t: "text", v: "太字" }] },
      { t: "text", v: "と" },
      { t: "em", c: [{ t: "text", v: "斜体" }] },
      { t: "text", v: "と" },
      { t: "code", v: "code" },
    ]);
    expect(parseInline("[ここ](https://example.com/a)")).toEqual([{ t: "link", href: "https://example.com/a", c: [{ t: "text", v: "ここ" }] }]);
    expect(parseInline("[悪い](javascript:alert(1))").some((x) => x.t === "link")).toBe(false);
    expect(parseInline("見て https://example.com/x。")[1]).toEqual({ t: "link", href: "https://example.com/x", c: [{ t: "text", v: "https://example.com/x" }] });
  });
});
