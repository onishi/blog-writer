import { describe, expect, it } from "vitest";
import { toHatena } from "../../../packages/writing-engine/hatena.ts";

describe("Markdown → はてな記法", () => {
  it("ranks headings from the top level used", () => {
    expect(toHatena("## 一\n\n本文。\n\n### 一の一\n\n#### 深い\n\n##### もっと深い\n")).toBe("*一\n\n本文。\n\n**一の一\n\n***深い\n\n***もっと深い\n");
  });

  it("keeps paragraphs and line breaks, and escapes marks at the start of a line", () => {
    expect(toHatena("一行目\n二行目\n\n* ではない行\n")).toBe("一行目\n二行目\n\n-ではない行\n");
    expect(toHatena("前\n- 途中のハイフン\n=====\n")).toBe("前\n - 途中のハイフン\n =====\n");
  });

  it("converts lists, nested and numbered", () => {
    expect(toHatena("- a\n  - b\n- c\n")).toBe("-a\n--b\n-c\n");
    expect(toHatena("1. 一\n2. 二\n   続き\n")).toBe("+一\n+二<br>続き\n");
  });

  it("converts quotes, code and rules", () => {
    expect(toHatena("> 引用\n> 二行目\n")).toBe(">>\n引用\n二行目\n<<\n");
    expect(toHatena("```ts\nconst a = 1 < 2;\n```\n")).toBe(">|ts|\nconst a = 1 < 2;\n||<\n");
    expect(toHatena("```\nx\n```\n")).toBe(">||\nx\n||<\n");
    expect(toHatena("---\n")).toBe("<hr>\n");
  });

  it("converts inline marks and links", () => {
    expect(toHatena("**強く**と*軽く*と`a<b`\n")).toBe("<strong>強く</strong>と<em>軽く</em>と<code>a&lt;b</code>\n");
    expect(toHatena("[公式](https://example.com/a)を見る\n")).toBe("[https://example.com/a:title=公式]を見る\n");
    expect(toHatena("[a:b](https://example.com)\n")).toBe('<a href="https://example.com">a:b</a>\n');
    expect(toHatena("![猫](https://example.com/c.png)\n")).toBe('<img src="https://example.com/c.png" alt="猫">\n');
    expect(toHatena("https://example.com はそのまま\n")).toBe("https://example.com はそのまま\n");
  });

  it("keeps text from turning into notation", () => {
    expect(toHatena("脚注ではない((これ))\n")).toBe("脚注ではない&#40;&#40;これ))\n");
    expect(toHatena("[google:検索]ではない\n")).toBe("&#91;google:検索]ではない\n");
    expect(toHatena("[注] は普通の括弧\n")).toBe("[注] は普通の括弧\n");
  });

  it("converts tables with a header row", () => {
    expect(toHatena("| 名前 | 数 |\n| --- | ---: |\n| 桜 | 3 |\n")).toBe("|*名前|*数|\n|桜|3|\n");
  });

  it("puts a space after the heading and list marks when asked", () => {
    const md = "## 見出し\n\n- a\n  - b\n1. c\n";
    expect(toHatena(md, { heading_space: true })).toBe("* 見出し\n\n-a\n--b\n+c\n");
    expect(toHatena(md, { list_space: true })).toBe("*見出し\n\n- a\n-- b\n+ c\n");
  });
});
