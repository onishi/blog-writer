// はてなブログへ下書きとして送る (SPEC P2「直接投稿」, ADR 0023).
//
// - Only a completed article, and only as a draft (`app:draft` yes): publishing stays with the
//   author, on はてなブログ. A preview (share) URL is asked for, so it can be read there first.
// - Sending again updates the same draft (PUT to its edit URL). If that entry has been published
//   meanwhile, nothing is sent: a PUT with draft yes would take it down, one without would
//   overwrite what is live. If it was deleted, a new draft is made.
// - The body goes in the format the settings say (Markdown or はてな記法): はてなブログ reads
//   an entry in the blog's own 編集モード, whatever the request says, so the two must match.
// - Credentials are secrets of the Worker: HATENA_ID, HATENA_BLOG_ID, HATENA_API_KEY (the key
//   from the blog's 詳細設定 → AtomPub). Basic auth over https.

import { toHatena } from "../../../packages/writing-engine/hatena.ts";
import * as drafts from "./drafts.ts";
import type { Env } from "./env.ts";
import { RegistryError } from "./registry.ts";
import * as settings from "./settings.ts";

export interface HatenaEntry {
  edit: string | null;
  url: string | null;
  preview: string | null;
  draft: boolean;
}

export function configured(env: Env): boolean {
  return !!(env.HATENA_ID && env.HATENA_BLOG_ID && env.HATENA_API_KEY);
}

function collection(env: Env): string {
  return `https://blog.hatena.ne.jp/${encodeURIComponent(env.HATENA_ID!)}/${encodeURIComponent(env.HATENA_BLOG_ID!)}/atom/entry`;
}

function auth(env: Env): string {
  const bytes = new TextEncoder().encode(`${env.HATENA_ID}:${env.HATENA_API_KEY}`);
  return "Basic " + btoa(String.fromCharCode(...bytes));
}

const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function entryXml(title: string, content: string): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<entry xmlns="http://www.w3.org/2005/Atom" xmlns:app="http://www.w3.org/2007/app">\n' +
    `  <title>${escapeXml(title)}</title>\n` +
    `  <content type="text/plain">${escapeXml(content)}</content>\n` +
    "  <app:control>\n    <app:draft>yes</app:draft>\n    <app:preview>yes</app:preview>\n  </app:control>\n" +
    "</entry>\n"
  );
}

const unescapeXml = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The links and draft flag of an Atom entry. Workers have no DOMParser; the entry is small and
 * regular, so attributes are read from each <link> element in any order. */
export function parseEntry(xml: string): HatenaEntry {
  const links: Record<string, string> = {};
  for (const m of xml.matchAll(/<(?:atom:)?link\b([^>]*)\/?>/g)) {
    const attrs = Object.fromEntries([...m[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map((a) => [a[1], unescapeXml(a[2])]));
    if (attrs.rel && attrs.href && !(attrs.rel in links)) links[attrs.rel] = attrs.href;
  }
  const draft = /<app:draft>\s*yes\s*<\/app:draft>/.test(xml);
  return { edit: links.edit ?? null, url: links.alternate ?? null, preview: links.preview ?? null, draft };
}

async function send(fetcher: typeof fetch, env: Env, method: string, url: string, body?: string): Promise<Response> {
  // only ever the blog's own AtomPub host, so an edit URL from the database cannot point elsewhere
  if (!url.startsWith("https://blog.hatena.ne.jp/")) throw new RegistryError("not a はてなブログ AtomPub URL", 500);
  try {
    return await fetcher(url, {
      method,
      headers: { Authorization: auth(env), ...(body ? { "Content-Type": "application/atom+xml; charset=utf-8" } : {}) },
      body,
    });
  } catch (e) {
    throw new RegistryError(`はてなブログにつながりません: ${(e as Error).message}`, 502);
  }
}

async function fail(res: Response, what: string): Promise<never> {
  const why = res.status === 401 ? "はてな ID か API キーが違います" : res.status === 404 ? "ブログが見つかりません（HATENA_BLOG_ID を確かめてください）" : `HTTP ${res.status}`;
  throw new RegistryError(`${what}: ${why}`, 502);
}

/** Send the completed article to はてなブログ as a draft, or update the draft sent before. */
export async function post(env: Env, id: string, actor: string | null, fetcher: typeof fetch = fetch) {
  if (!configured(env)) throw new RegistryError("はてなブログの設定がありません（HATENA_ID・HATENA_BLOG_ID・HATENA_API_KEY）", 503);
  const v = await drafts.view(env, id);
  if (v.stage !== "done" || !v.completed) throw new RegistryError("完成にした記事だけを送れます", 409);
  const done = v.versions.find((x) => x.id === v.completed!.body);
  const markdown = (done?.content as { markdown?: string } | undefined)?.markdown ?? "";
  const s = await settings.get(env);
  const content = s.format === "hatena" ? toHatena(markdown, s.hatena) : markdown;
  const title = v.title ?? v.brief.theme;
  const xml = entryXml(title, content);

  const prev = await env.DB.prepare("SELECT hatena_edit_url FROM drafts WHERE id = ?").bind(id).first<{ hatena_edit_url: string | null }>();
  let res: Response | null = null;
  let action = "create";
  if (prev?.hatena_edit_url) {
    const cur = await send(fetcher, env, "GET", prev.hatena_edit_url);
    if (cur.ok) {
      if (!parseEntry(await cur.text()).draft) throw new RegistryError("はてなブログで公開済みなので送りません。直すときは、はてなブログで編集してください", 409);
      res = await send(fetcher, env, "PUT", prev.hatena_edit_url, xml);
      if (!res.ok) await fail(res, "下書きを更新できません");
      action = "update";
    } else if (cur.status !== 404) {
      await fail(cur, "前に送った下書きを確かめられません");
    }
    // 404: deleted on はてなブログ; send a new one
  }
  if (!res) {
    res = await send(fetcher, env, "POST", collection(env), xml);
    if (res.status !== 201 && !res.ok) await fail(res, "下書きを送れません");
  }
  const entry = parseEntry(await res.text());
  const edit = entry.edit ?? res.headers.get("Location") ?? prev?.hatena_edit_url ?? null;
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET hatena_edit_url = ?, hatena_url = ?, hatena_preview_url = ?, hatena_posted_at = ? WHERE id = ?").bind(edit, entry.url, entry.preview, at, id),
    drafts.event(env, id, "post_hatena", v.completed.body, actor, JSON.stringify({ action, format: s.format, url: entry.url })),
  ]);
  return { action, format: s.format, draft: await drafts.view(env, id) };
}
