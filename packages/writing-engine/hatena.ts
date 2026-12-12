// Markdown → はてな記法 (Hatena Blog's "はてな記法モード"), for copying a finished body into the
// blog. Bodies are kept in Markdown; this only converts them on the way out.
//
// Headings become *, **, *** by their rank in the article (the top level used becomes 大見出し).
// Lists become - / + (nested by indent), quotes >> <<, code >|lang| ||<, tables |*head|.
// Hatena syntax has no bold, inline code, rule or Markdown links of its own, so those become
// HTML (allowed in はてな記法モード) or [url:title=...]. Text that Hatena would read as syntax
// is escaped: a line starting with a mark gets a leading space, (( becomes &#40;&#40;, and [ before
// a notation-like word becomes &#91;.

import { splitBlocks } from "./blocks.ts";

const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain text that Hatena must not read as notation. */
function escapeText(s: string): string {
  return s.replace(/\(\(/g, "&#40;&#40;").replace(/\[(?=[A-Za-z]+:|:|\$|\])/g, "&#91;");
}

/** Inline Markdown: code, images, links, bold, italic; the rest is text. */
export function inline(s: string): string {
  let out = "";
  let text = "";
  const flush = () => {
    out += escapeText(text);
    text = "";
  };
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^`([^`\n]+)`/.exec(rest))) {
      flush();
      out += `<code>${html(m[1])}</code>`;
    } else if ((m = /^!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/.exec(rest))) {
      flush();
      out += `<img src="${html(m[2])}" alt="${html(m[1])}">`;
    } else if ((m = /^\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/.exec(rest))) {
      flush();
      const label = m[1].replace(/[`*_]/g, "");
      // a title with ] or : would end the notation early: write the link in HTML instead
      out += /[\]:]/.test(label) ? `<a href="${html(m[2])}">${html(label)}</a>` : `[${m[2]}:title=${label}]`;
    } else if ((m = /^\*\*([^*\n]+)\*\*/.exec(rest)) || (m = /^__([^_\n]+)__/.exec(rest))) {
      flush();
      out += `<strong>${inline(m[1])}</strong>`;
    } else if ((m = /^\*([^*\n]+)\*/.exec(rest))) {
      flush();
      out += `<em>${inline(m[1])}</em>`;
    } else {
      text += s[i];
      i++;
      continue;
    }
    i += m[0].length;
  }
  flush();
  return out;
}

/** A line of text: a leading space keeps a mark at the start from being read as notation. */
const line = (s: string) => {
  const t = inline(s);
  return /^[*\-+:|>=]/.test(t) ? ` ${t}` : t;
};

export interface HatenaOptions {
  /** `* 見出し` instead of `*見出し`. */
  heading_space?: boolean;
  /** `- 項目` instead of `-項目`. */
  list_space?: boolean;
}

const FENCE = /^\s*(```|~~~)\s*([\w+#.-]*)/;

function block(b: string, rank: Map<number, number>, o: HatenaOptions): string {
  const lines = b.split("\n");
  let m: RegExpExecArray | null;
  if ((m = /^(#{1,6})\s+(.*)$/.exec(b)) && lines.length === 1) {
    return "*".repeat(Math.min(3, rank.get(m[1].length) ?? 1)) + (o.heading_space ? " " : "") + inline(m[2].trim());
  }
  if ((m = FENCE.exec(lines[0]))) {
    const end = lines.length > 1 && /^\s*(```|~~~)\s*$/.test(lines[lines.length - 1]) ? -1 : undefined;
    return [m[2] ? `>|${m[2]}|` : ">||", ...lines.slice(1, end), "||<"].join("\n");
  }
  if (lines.length === 1 && /^\s*([-*_])(\s*\1){2,}\s*$/.test(b)) return "<hr>";
  if (lines.every((l) => /^\s*>/.test(l))) return [">>", ...lines.map((l) => line(l.replace(/^\s*>\s?/, ""))), "<<"].join("\n");
  if (lines.every((l) => /^\s*\|.*\|\s*$/.test(l))) return table(lines);
  const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  if (item.test(lines[0])) {
    const out: string[] = [];
    for (const l of lines) {
      const x = item.exec(l);
      if (x) {
        const depth = Math.min(3, 1 + Math.floor(x[1].replace(/\t/g, "  ").length / 2));
        out.push((/\d/.test(x[2]) ? "+" : "-").repeat(depth) + (o.list_space ? " " : "") + inline(x[3]));
      } else out[out.length - 1] += "<br>" + inline(l.trim());
    }
    return out.join("\n");
  }
  return lines.map(line).join("\n");
}

function table(lines: string[]): string {
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
  const sep = (l: string) => cells(l).every((c) => /^:?-{1,}:?$/.test(c));
  const head = lines.length > 1 && sep(lines[1]);
  return lines
    .filter((l, i) => !(head && i === 1))
    .map((l, i) => "|" + cells(l).map((c) => (head && i === 0 ? "*" : "") + inline(c)).join("|") + "|")
    .join("\n");
}

/** A Markdown body in はてな記法. Blocks stay one blank line apart (one paragraph each). */
export function toHatena(markdown: string, options: HatenaOptions = {}): string {
  const blocks = splitBlocks(markdown);
  const levels = [...new Set(blocks.flatMap((b) => (/^(#{1,6})\s/.exec(b) && !b.includes("\n") ? [/^#+/.exec(b)![0].length] : [])))].sort();
  const rank = new Map(levels.map((l, i) => [l, i + 1]));
  return blocks.map((b) => block(b, rank, options)).join("\n\n") + "\n";
}
