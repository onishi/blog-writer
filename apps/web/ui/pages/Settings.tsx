import { useState } from "react";
import { toHatena } from "../../../../packages/writing-engine/hatena.ts";
import { api } from "../api.ts";
import { Err, useAction, useApi } from "../hooks.tsx";
import { type Format, FORMATS, type Settings, useSettings } from "../settings.tsx";

const SAMPLE = "## 見出し\n\n本文の段落。\n\n### 小さな見出し\n\n- 項目\n  - 入れ子の項目\n1. 番号付きの項目\n";

const HATENA: [keyof Settings["hatena"], string, string][] = [
  ["heading_space", "見出しの記号のあとに空白を入れる", "*見出し → * 見出し"],
  ["list_space", "リストの記号のあとに空白を入れる", "-項目 → - 項目"],
];

/** 設定: the default format, and how はてな記法 is written. Saved on the service. */
export function SettingsPage() {
  const [settings, save] = useSettings();
  const act = useAction();
  const [saved, setSaved] = useState(false);
  const change = (c: Partial<Settings>) =>
    act.run(async () => {
      await save(c);
      setSaved(true);
      setTimeout(() => setSaved(false), 1200);
    });
  if (!settings) return <p className="muted">読み込み中…</p>;
  return (
    <>
      <div className="row">
        <h1 style={{ flex: 1 }}>設定</h1>
        <span className="muted">{act.busy ? "保存しています…" : saved ? "保存しました" : "変えるとすぐ保存します（どの端末でも同じ設定）"}</span>
      </div>
      <Err error={act.error} />

      <h2>記法</h2>
      <p className="muted">完成した本文をコピー・ダウンロードするときと、本文の表示で、最初に選ばれる形式です。下書きの画面で、その場だけ切り替えることもできます。</p>
      {(Object.keys(FORMATS) as Format[]).map((f) => (
        <label key={f} className="option">
          <input type="radio" name="format" checked={settings.format === f} disabled={act.busy} onChange={() => change({ format: f })} /> {FORMATS[f]}
          {f === "hatena" && <span className="muted">（はてなブログの「はてな記法モード」に貼る形）</span>}
        </label>
      ))}

      <h2>はてな記法の書き方</h2>
      {HATENA.map(([k, label, example]) => (
        <label key={k} className="option">
          <input type="checkbox" checked={settings.hatena[k]} disabled={act.busy} onChange={(e) => change({ hatena: { ...settings.hatena, [k]: e.target.checked } })} /> {label}{" "}
          <span className="muted">（{example}）</span>
        </label>
      ))}
      <div className="grid">
        <div>
          <h3>Markdown（本文の持ち方）</h3>
          <pre className="article">{SAMPLE}</pre>
        </div>
        <div>
          <h3>はてな記法で書き出すと</h3>
          <pre className="article">{toHatena(SAMPLE, settings.hatena)}</pre>
        </div>
      </div>

      <Connections />
    </>
  );
}

interface Connection {
  id: string;
  client: string;
  client_uri: string | null;
  scope: string[];
  created_at: string;
}

const SCOPE_LABELS: Record<string, string> = {
  "blog:read": "過去記事・文体・下書きを読む",
  "drafts:write": "下書きを作る・保存・承認",
  "drafts:generate": "AI で生成・部分修正",
};

/** MCP clients the author connected (Phase 9): the URL to add, and the grants to revoke. */
function Connections() {
  const r = useApi<{ connections: Connection[] }>("/connections");
  const act = useAction();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const url = `${location.origin}/mcp`;
  const revoke = (id: string) =>
    act.run(async () => {
      await api(`/connections/${id}`, { method: "DELETE" });
      setConfirm(null);
      r.reload();
    });
  return (
    <>
      <h2>AI との接続（MCP）</h2>
      <p className="muted">
        Claude などの AI に、次の URL をカスタムコネクタ（リモート MCP サーバー）として加えると、AI から過去記事を探したり、本人の文体で書くための指示を受け取ったり、書いた文章の事実とリンクを確かめたりできます。接続するときに
        Wagaya ID でログインし、許可する範囲を選びます。
      </p>
      <div className="row">
        <code className="mcp-url">{url}</code>
        <button
          onClick={() =>
            act.run(async () => {
              await navigator.clipboard.writeText(url);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? "✓ コピーしました" : "URL をコピー"}
        </button>
      </div>
      <Err error={r.error ?? act.error} />
      {!r.data ? (
        <p className="muted">読み込み中…</p>
      ) : r.data.connections.length === 0 ? (
        <p className="muted">接続している AI はありません。</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>接続した AI</th>
              <th>許可した範囲</th>
              <th>接続した日</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {r.data.connections.map((c) => (
              <tr key={c.id}>
                <td>
                  {c.client}
                  {c.client_uri && <div className="muted">{c.client_uri}</div>}
                </td>
                <td>{c.scope.map((s) => SCOPE_LABELS[s] ?? s).join("、")}</td>
                <td className="muted">{new Date(c.created_at).toLocaleDateString("ja-JP")}</td>
                <td>
                  {confirm === c.id ? (
                    <span className="row">
                      <button className="danger" disabled={act.busy} onClick={() => revoke(c.id)}>
                        接続を取り消す
                      </button>
                      <button className="link" onClick={() => setConfirm(null)}>
                        やめる
                      </button>
                    </span>
                  ) : (
                    <button onClick={() => setConfirm(c.id)}>取り消す…</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted">取り消すと、その AI はすぐに使えなくなります。もう一度使うときは、AI の側から接続し直します。</p>
    </>
  );
}
