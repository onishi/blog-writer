import { useState } from "react";
import { toHatena } from "../../../../packages/writing-engine/hatena.ts";
import { Err, useAction } from "../hooks.tsx";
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
    </>
  );
}
