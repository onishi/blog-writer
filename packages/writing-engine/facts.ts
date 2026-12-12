// Checking the facts in a written article (ROADMAP Phase 6 校正, SPEC 捏造禁止).
//
// A model told to use only the facts it was given still adds some: a clinic, how often, what a
// doctor said. The author decided (2026-12-10) that facts may come from the brief or from the
// author's own past articles, and nothing else. This finds the fact-like phrases in an article
// and says where each one is backed:
//   brief    the brief says it
//   past     one of the author's articles in the artifact says it (which ones)
//   unknown  neither: to check before publishing (要確認)
// It is a lexical check: it finds phrases, not claims, so it can miss a fact told in plain
// words and flag a phrase that is fine. Its job is to point the author's eyes.
//
// No Node APIs and only erasable TypeScript syntax, like engine.ts.

import { type Article, type Brief, pyJson } from "./engine.ts";

export const FACTS_VERSION = "facts-1";

export type FactSource = "brief" | "past" | "unknown";

export interface Fact {
  text: string;
  kind: "number" | "place" | "institution" | "person" | "speech" | "name" | "detail";
  source: FactSource;
  /** the past articles that say it (source "past"), newest first, at most 3 */
  articles: { id: string; title: string; published_at: string | null }[];
  /** where it first appears in the article (code points) */
  at: number;
}

const NUM = "[0-9０-９]+(?:[.,][0-9]+)?|[一二三四五六七八九十百千]+";
const PATTERNS: [Fact["kind"], RegExp][] = [
  // quoted words someone said: 「…」と言われ / と言った / と聞いた
  ["speech", /「[^「」\n]{2,60}」(?=と(?:言われ|言っ|言う|聞い|聞か|勧め|告げ))/gu],
  // a count with its unit: 10ヶ月, 週に二度, 50歳, 3回
  [
    "number",
    new RegExp(
      `(?:週|月|年|日)に(?:${NUM})(?:度|回)(?:か(?:${NUM})(?:度|回))?|(?:${NUM})(?:ヶ月|か月|カ月|年間|年|歳|才|日間|日|週間|回|度|時間|分|人|名|円|万円|キロ|km|kg|%|％|割|階|号)`,
      "gu",
    ),
  ],
  // clinics, schools, companies: 整形外科, 耳鼻咽喉科, 〇〇病院
  ["institution", /[一-鿿ァ-ヴー]{1,8}(?:科|院|クリニック|大学|高校|中学|小学校|会社|銀行|図書館|駅)/gu],
  // places: 京都市, 左京区, 北海道
  ["place", /(?:北海道|東京都|[一-鿿]{2,3}[府県])?(?:[一-鿿]{1,3}[市郡区町村])+(?![一-鿿])|北海道|東京都|[一-鿿]{2,3}[府県](?![一-鿿])/gu],
  // which side, which part: 左肩, 右半分, 右目
  ["detail", /[左右](?:肩|腕|手|足|膝|ひざ|腰|目|耳|頬|半分|半面|半身|側)/gu],
  // who: 理学療法士, 看護師, 主治医
  ["person", /[一-鿿]{2,6}(?:士|師|医)(?![一-鿿])/gu],
  // people: 〇〇さん, id:foo (not 書くん, ちゃんと)
  ["person", /[一-鿿ァ-ヴA-Za-z]{1,8}(?:さん|氏|先生)|[一-鿿ァ-ヴA-Za-z]{2,8}(?:くん|ちゃん)(?!と)|id:[A-Za-z0-9_-]+/gu],
  // names of things: English words (products, services) and long katakana words (ステロイド);
  // short katakana words are mostly everyday loanwords (ペース, レベル)
  ["name", /[ァ-ヴー]{5,}|[A-Za-z][A-Za-z0-9.+#-]{2,}/gu],
];

// words that look like facts but are part of ordinary writing
const ORDINARY = new Set(["通院", "入院", "退院", "病院", "先生", "一度", "二度", "一日", "一年", "一回", "一人", "毎日", "今日", "一つ"]);
const PLACE_WORDS = /^(?:市|区|町|村|郡)|(?:地区|都市|町村)$/u;

const norm = (s: string) => s.normalize("NFKC").toLowerCase();

/** Fact-like phrases in the article, each once, in order of first appearance. */
export function findFacts(markdown: string): { text: string; kind: Fact["kind"]; at: number }[] {
  const text = markdown.replace(/^#+\s.*$/gmu, (h) => " ".repeat(h.length)); // headings are not facts
  const found = new Map<string, { text: string; kind: Fact["kind"]; at: number }>();
  for (const [kind, re] of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const t = m[0].trim();
      if (!t || ORDINARY.has(t) || (kind === "place" && PLACE_WORDS.test(t))) continue;
      const key = norm(t);
      // a longer phrase already covers it (整形外科 inside 近くの整形外科, 10 inside 10ヶ月)
      if ([...found.keys()].some((k) => k.includes(key))) continue;
      for (const k of [...found.keys()]) if (key.includes(k)) found.delete(k);
      const at = [...markdown.slice(0, m.index)].length;
      found.set(key, { text: t, kind, at });
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at);
}

/** What the phrase must be found as: the quote without its brackets, the rest as written. */
const needle = (f: { text: string; kind: Fact["kind"] }) => norm(f.kind === "speech" ? f.text.slice(1, -1) : f.text);

/**
 * Where each fact in the article is backed. `common`: the author's habitual words (engine.common),
 * never flagged. `exclude`: articles not to count as backing (an eval task's own article).
 */
export function checkFacts(
  markdown: string,
  brief: Brief,
  corpus: Article[],
  common: Set<string> = new Set(),
  exclude: string[] = [],
): Fact[] {
  const briefText = norm(pyJson(brief));
  const skip = new Set(exclude);
  const texts = corpus
    .filter((a) => !skip.has(a.id))
    .map((a) => ({ a, t: norm(`${a.title}\n${a.text}`) }))
    .sort((x, y) => ((y.a.published_at ?? "") > (x.a.published_at ?? "") ? 1 : -1));
  const out: Fact[] = [];
  for (const f of findFacts(markdown)) {
    const n = needle(f);
    if (common.has(n)) continue;
    if (briefText.includes(n)) {
      out.push({ ...f, source: "brief", articles: [] });
      continue;
    }
    const hits = texts.filter((x) => x.t.includes(n)).slice(0, 3);
    out.push({
      ...f,
      source: hits.length ? "past" : "unknown",
      articles: hits.map(({ a }) => ({ id: a.id, title: a.title, published_at: a.published_at })),
    });
  }
  return out;
}

// -- links -------------------------------------------------------------------------------------

export type LinkSource = "past" | "external" | "suspect";

export interface LinkCheck {
  url: string;
  label: string | null;
  /** past: one of the author's articles; external: another site; suspect: likely made up */
  source: LinkSource;
  article: { id: string; title: string } | null;
  at: number;
}

const PLACEHOLDER_HOSTS = /(^|\.)(example\.(com|net|org|jp)|localhost|test|invalid)$/i;
const normUrl = (u: string) => u.replace(/^https?:\/\//i, "").replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
const hostOf = (u: string) => /^https?:\/\/([^/?#]+)/i.exec(u)?.[1].toLowerCase() ?? "";

/**
 * Every link in the article and whether it is real: one of the author's past articles, another
 * site, or suspect (a placeholder host, or the blog's own host with no such article).
 */
export function checkLinks(markdown: string, corpus: Article[]): LinkCheck[] {
  const byUrl = new Map(corpus.filter((a) => a.url).map((a) => [normUrl(a.url!), a]));
  const blogHosts = new Set(corpus.filter((a) => a.url).map((a) => hostOf(a.url!)));
  const out: LinkCheck[] = [];
  const seen = new Set<number>();
  const add = (url: string, label: string | null, at: number) => {
    if (seen.has(at)) return;
    seen.add(at);
    const a = byUrl.get(normUrl(url));
    const host = hostOf(url);
    const source: LinkSource = a ? "past" : PLACEHOLDER_HOSTS.test(host) || blogHosts.has(host) ? "suspect" : "external";
    out.push({ url, label, source, article: a ? { id: a.id, title: a.title } : null, at });
  };
  for (const m of markdown.matchAll(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g)) add(m[2], m[1] || null, m.index! + m[1].length + 3);
  for (const m of markdown.matchAll(/https?:\/\/[^\s<>"）」、。)\]]+/g)) add(m[0], null, m.index!);
  return out.sort((x, y) => x.at - y.at);
}
