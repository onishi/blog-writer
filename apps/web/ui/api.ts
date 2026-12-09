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

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: init.body === undefined ? {} : { "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}（JSON ではない応答。ログインが切れていませんか）` }));
  if (!res.ok) {
    const msg = String(data.error ?? `HTTP ${res.status}`);
    if (res.status === 503 && msg.startsWith("login is not configured")) {
      throw new ApiError("ログインがまだ設定されていないため、使えません（Cloudflare Access の設定待ち）。", 503);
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

export const STAGE_LABELS: Record<string, string> = {
  plan: "企画",
  outline: "構成",
  body: "本文",
  proofread: "校正（Phase 6）",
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
