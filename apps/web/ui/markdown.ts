// A small Markdown reader for previewing a body, block by block (Phase 6). It builds plain
// objects that the UI turns into React elements: no HTML is ever injected, and links keep only
// http(s) URLs. It covers what the blog uses: headings, paragraphs (a line break is kept),
// lists, quotes, code, rules, and inline bold / italic / code / links / bare URLs.

export type Inline =
  | { t: "text"; v: string }
  | { t: "br" }
  | { t: "strong" | "em"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "heading"; level: number; c: Inline[] }
  | { t: "para"; c: Inline[] }
  | { t: "list"; ordered: boolean; items: Inline[][] }
  | { t: "quote"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "hr" };

const safeUrl = (u: string) => (/^https?:\/\/[^\s<>"]+$/i.test(u) ? u : null);

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpExecArray | null;
    if (s[i] === "\n") {
      flush();
      out.push({ t: "br" });
      i++;
    } else if ((m = /^`([^`\n]+)`/.exec(rest))) {
      flush();
      out.push({ t: "code", v: m[1] });
      i += m[0].length;
    } else if ((m = /^!?\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(rest))) {
      flush();
      const href = safeUrl(m[2]);
      const label = m[1] || m[2];
      out.push(href ? { t: "link", href, c: parseInline(label) } : { t: "text", v: m[0] });
      i += m[0].length;
    } else if ((m = /^\*\*([^*\n]+)\*\*/.exec(rest)) || (m = /^__([^_\n]+)__/.exec(rest))) {
      flush();
      out.push({ t: "strong", c: parseInline(m[1]) });
      i += m[0].length;
    } else if ((m = /^\*([^*\n]+)\*/.exec(rest))) {
      flush();
      out.push({ t: "em", c: parseInline(m[1]) });
      i += m[0].length;
    } else if ((m = /^https?:\/\/[^\s<>"）」、。]+/.exec(rest)) && !/[A-Za-z0-9]$/.test(text)) {
      flush();
      out.push({ t: "link", href: m[0], c: [{ t: "text", v: m[0] }] });
      i += m[0].length;
    } else {
      text += s[i];
      i++;
    }
  }
  flush();
  return out;
}

/** One block of splitBlocks (a run of lines without blank lines). */
export function parseBlock(block: string): Block {
  const lines = block.split("\n");
  let m: RegExpExecArray | null;
  if ((m = /^(#{1,6})\s+(.*)$/.exec(block)) && lines.length === 1) return { t: "heading", level: m[1].length, c: parseInline(m[2].trim()) };
  if (/^\s*(```|~~~)/.test(lines[0])) {
    const end = lines.length > 1 && /^\s*(```|~~~)\s*$/.test(lines[lines.length - 1]) ? -1 : undefined;
    return { t: "code", v: lines.slice(1, end).join("\n") };
  }
  if (lines.length === 1 && /^\s*([-*_])(\s*\1){2,}\s*$/.test(block)) return { t: "hr" };
  if (lines.every((l) => /^\s*>/.test(l))) return { t: "quote", c: parseInline(lines.map((l) => l.replace(/^\s*>\s?/, "")).join("\n")) };
  const bullet = /^\s*[-*+]\s+/;
  const num = /^\s*\d+[.)]\s+/;
  for (const [re, ordered] of [[bullet, false], [num, true]] as const) {
    if (re.test(lines[0])) {
      const items: string[] = [];
      for (const l of lines) {
        if (re.test(l)) items.push(l.replace(re, ""));
        else items[items.length - 1] += "\n" + l.trim();
      }
      return { t: "list", ordered, items: items.map(parseInline) };
    }
  }
  return { t: "para", c: parseInline(block) };
}
