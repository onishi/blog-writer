// Calls to the writing service API (same origin; Cloudflare Access signs the browser in).

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}

/** The updated_at of each draft as the screen last loaded it, sent with writes (If-Match). */
export const seenDrafts = new Map<string, string>();

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = init.body === undefined ? {} : { "Content-Type": "application/json" };
  const draft = /^\/drafts\/(dr_[^/]+)\//.exec(path)?.[1];
  if (method !== "GET" && draft && seenDrafts.has(draft)) headers["If-Match"] = seenDrafts.get(draft)!;
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}（JSON ではない応答。ログインが切れていませんか）` }));
  if (!res.ok) {
    const msg = String(data.error ?? `HTTP ${res.status}`);
    if (res.status === 503 && msg.startsWith("login is not configured")) {
      throw new ApiError("ログインがまだ設定されていないため、使えません（Wagaya ID の設定待ち）。", 503);
    }
    if (res.status === 401 && data.login) {
      // not signed in (or the session ran out): sign in with Wagaya ID and come back here
      location.href = `${data.login}?return=${encodeURIComponent("/" + location.hash)}`;
      throw new ApiError("ログインしています…", 401);
    }
    if (res.status === 403 && msg === "this account is not allowed") {
      throw new ApiError("このアカウントは利用者に登録されていません。", 403);
    }
    if (res.status === 409 && msg.startsWith("this draft was changed after you loaded it")) {
      throw new ApiError("この下書きは、読み込んだあとに変わっています（別のタブなど）。ページを再読み込みしてからやり直してください。", 409);
    }
    throw new ApiError(msg, res.status, data.details ?? []);
  }
  return data as T;
}

export const ASPECTS: Record<string, string> = {
  vocabulary: "語彙・言い回し",
  structure: "構成・見出し",
  mood: "雰囲気",
  logic: "論理展開",
};

/** 題材の難しさ, 1–3 (index 0 unused). */
export const DIFFICULTY_LABELS = ["", "書き慣れた題材", "ふつう", "難しい題材"];

export const STAGE_LABELS: Record<string, string> = {
  plan: "企画",
  outline: "構成",
  body: "本文",
  proofread: "校正",
  done: "完成",
};

/** Articles picked in the library for the next draft: [[id, aspects]] plus titles to show. */
export interface Pick {
  id: string;
  title: string;
  aspects: string[];
}

const KEY = "bw.picks";
export const picks = {
  get: (): Pick[] => JSON.parse(localStorage.getItem(KEY) ?? "[]"),
  set: (p: Pick[]) => localStorage.setItem(KEY, JSON.stringify(p)),
};

export const go = (path: string) => {
  location.hash = path;
};
