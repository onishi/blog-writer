import { useId, useState } from "react";
import { ASPECTS, type Pick } from "../api.ts";
import { useApi } from "../hooks.tsx";

export interface BriefValue {
  theme: string;
  key_points: string[];
  purpose: string;
  audience: string;
  target_length: number;
  memo?: string;
  options: { use_profile: boolean; mode: number | null; pinned: [string, string[]][]; years?: [number, number] | null };
}

/** The brief and its options, for a new draft and for changing one. */
export function BriefForm(props: {
  initial?: Partial<BriefValue>;
  picks: Pick[];
  onPicks?: (p: Pick[]) => void;
  submit: string;
  busy: boolean;
  onSubmit: (v: BriefValue) => void;
  artifactId?: string;
}) {
  const i = props.initial ?? {};
  const fid = useId();
  const [theme, setTheme] = useState(i.theme ?? "");
  const [points, setPoints] = useState((i.key_points ?? []).join("\n"));
  const [purpose, setPurpose] = useState(i.purpose && i.purpose !== "（指定なし）" ? i.purpose : "");
  const [audience, setAudience] = useState(i.audience && i.audience !== "（指定なし）" ? i.audience : "");
  const [length, setLength] = useState(i.target_length ?? 1500);
  const [memo, setMemo] = useState(i.memo ?? "");
  const [useProfile, setUseProfile] = useState(i.options?.use_profile ?? true);
  const [mode, setMode] = useState<number | null>(i.options?.mode ?? null);
  const [from, setFrom] = useState(i.options?.years ? String(i.options.years[0]) : "");
  const [to, setTo] = useState(i.options?.years ? String(i.options.years[1]) : "");
  const customized = !!(purpose || audience || (i.target_length && i.target_length !== 1500) || i.options?.mode != null || i.options?.years || i.options?.use_profile === false || props.picks.length);
  const years: [number, number] | null = from || to ? [Number(from || 1990), Number(to || 2100)] : null;
  const profile = useApi<{ current_era: string; clusters: { index: number; name: string }[] }>(`/profile${props.artifactId ? `?artifact_id=${props.artifactId}` : ""}`);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit({
          theme,
          key_points: points.split("\n").map((p) => p.trim()).filter(Boolean),
          purpose,
          audience,
          target_length: Number(length),
          memo,
          options: { use_profile: useProfile, mode: useProfile ? mode : null, pinned: props.picks.map((p) => [p.id, p.aspects]), years },
        });
      }}
    >
      <label htmlFor={`${fid}-theme`}>
        テーマ<span className="tag-required">必須</span>
      </label>
      <input id={`${fid}-theme`} value={theme} onChange={(e) => setTheme(e.target.value)} required placeholder="例：新しい Mac を買ったときの設定" />
      <label htmlFor={`${fid}-points`}>
        盛り込む事実・体験<span className="tag-optional">任意</span>
      </label>
      <textarea id={`${fid}-points`} rows={4} value={points} onChange={(e) => setPoints(e.target.value)} placeholder={"1 行に 1 つ、書きたい順に。ここ（と下のメモ）にない事実は AI に書かせません\n例：Homebrew から入れた\n例：Caps Lock を Control にした"} />
      <MemoField value={memo} onChange={setMemo} />
      <details className="optional" open={customized}>
        <summary>
          詳しく指定する <span className="tag-optional">任意</span>
          <span className="muted">目的・読者・文字数・書き方のモード・参考記事など</span>
        </summary>
      <div className="grid">
        <div>
          <label htmlFor={`${fid}-purpose`}>目的</label>
          <input id={`${fid}-purpose`} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
        </div>
        <div>
          <label htmlFor={`${fid}-audience`}>想定読者</label>
          <input id={`${fid}-audience`} value={audience} onChange={(e) => setAudience(e.target.value)} />
        </div>
        <div>
          <label htmlFor={`${fid}-length`}>目安の文字数</label>
          <input id={`${fid}-length`} type="number" min={200} max={20000} step={100} value={length} onChange={(e) => setLength(Number(e.target.value))} />
        </div>
        <div>
          <label htmlFor={`${fid}-mode`}>書き方のモード</label>
          <select id={`${fid}-mode`} value={mode ?? ""} disabled={!useProfile} onChange={(e) => setMode(e.target.value === "" ? null : Number(e.target.value))}>
            <option value="">おまかせ（参考記事から選ぶ）</option>
            {profile.data?.clusters.map((c) => (
              <option key={c.index} value={c.index}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <label>参考記事の年代（自動で選ぶ記事をこの期間に限る。空なら全期間。指定した記事は年代によらず使う）</label>
      <div className="row">
        <input type="number" min={1990} max={2100} placeholder="から" value={from} onChange={(e) => setFrom(e.target.value)} style={{ width: "8em" }} />
        年〜
        <input type="number" min={1990} max={2100} placeholder="まで" value={to} onChange={(e) => setTo(e.target.value)} style={{ width: "8em" }} />
        年
        {profile.data?.current_era && /^\d{4}-\d{4}$/.test(profile.data.current_era) && (
          <button
            type="button"
            onClick={() => {
              const [a, b] = profile.data!.current_era.split("-");
              setFrom(a);
              setTo(b);
            }}
          >
            今の時期（{profile.data.current_era.replace("-", "〜")}）
          </button>
        )}
        {(from || to) && (
          <button type="button" onClick={() => (setFrom(""), setTo(""))}>
            全期間
          </button>
        )}
      </div>
      <label className="option">
        <input type="checkbox" checked={useProfile} onChange={(e) => setUseProfile(e.target.checked)} />
        文体プロファイルを使う（あなたの書き方を学んだもの。外すと普通の AI の文章になります）
      </label>
      <label>参考にする記事（学習ライブラリで選ぶ）</label>
      {!props.picks.length && <p className="muted">指定なし（関連する記事を自動で選びます）</p>}
      {props.picks.map((p) => (
        <div className="row" key={p.id}>
          {p.title}
          <span className="muted">{p.aspects.length ? p.aspects.map((a) => ASPECTS[a]).join("・") : "全体"}</span>
          {props.onPicks && (
            <button type="button" onClick={() => props.onPicks!(props.picks.filter((x) => x.id !== p.id))}>
              外す
            </button>
          )}
        </div>
      ))}
      </details>
      <p>
        <button className="primary big" disabled={props.busy || !theme.trim()}>
          {props.busy ? "処理中…" : props.submit}
        </button>
      </p>
    </form>
  );
}

/** 下書き・メモ: a partial draft or notes of what to write; plan, outline and body follow it. */
export function MemoField({ value, onChange, rows = 6, bare = false }: { value: string; onChange: (v: string) => void; rows?: number; bare?: boolean }) {
  const id = useId();
  return (
    <>
      {!bare && (
      <>
      <label htmlFor={id}>
        下書き・メモ<span className="tag-optional">任意</span>
      </label>
      <p className="muted" style={{ margin: "0 0 6px" }}>
        途中まで書いた下書きや、こういうことを書こうというメモ。企画・構成・本文がこれに沿います
      </p>
      </>
      )}
      <textarea
        id={id}
        aria-label={bare ? "下書き・メモ" : undefined}
        rows={rows}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={"例：\n書き出しは「Mac を買ったらまずやること」から。\nDock は左、トラックパッドはタップでクリック。\n最後に、毎回同じ設定をしているので自分用のメモとして残す、と締める。"}
      />
      <p className="muted counter">{[...value].length.toLocaleString()} 字（20,000 字まで）。メモにある事実は、依頼にある事実として本文に使われます。</p>
    </>
  );
}
