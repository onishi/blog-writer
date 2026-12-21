import { useState } from "react";
import { api, DIFFICULTY_LABELS, go, STAGE_LABELS } from "../api.ts";
import { Err, useAction, useApi } from "../hooks.tsx";
import { EvaluationView } from "./Evaluation.tsx";
import { PreferenceReview } from "./Preferences.tsx";

interface Profile {
  artifact_id: string;
  profile_id: string;
  current_era: string;
  articles: number;
  clusters: { index: number; name: string; description: string; size: number }[];
  eras?: string[];
  preferences?: { text: string; mode: number | null; era: string | null }[];
}
interface DraftItem {
  id: string;
  theme: string;
  stage: string;
  artifact_id: string;
  updated_at: string;
}

interface Metrics {
  edit_distance: number | null;
  body_chars: number;
  proofread_minutes: number | null;
  steps: number;
  plan_first: boolean;
  outline_first: boolean;
  title_kept: boolean;
  revisions: number;
  revisions_kept: number;
}
interface MetricsView {
  drafts: { id: string; theme: string; title: string | null; completed_at: string; learning_excluded: boolean; rating: number | null; difficulty: number | null; batch: boolean; metrics: Metrics | null }[];
  sync: { cursor: number; pulled_at: string | null; acked_at: string | null; pending: number; last_run: Run | null; last_ok_at: string | null };
  by: { length: Group[]; difficulty: Group[]; flow: Group[]; mode: Group[]; artifact: Group[] };
  active_artifact: string | null;
}
type Step = { ok: boolean; error?: string; skipped?: string } & Record<string, number | string | boolean | undefined>;
interface Run {
  started_at: string;
  finished_at: string;
  ok: boolean;
  steps: { pull?: Step; learn?: Step; screen?: Step };
  pending_preferences: number | null;
}
interface Group {
  key: string;
  n: number;
  edit_distance: number | null;
  proofread_minutes: number | null;
  revisions_kept: number | null;
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");
const when = (t: string | null) => (t ? new Date(t).toLocaleString("ja-JP") : "まだ");
const duration = (m: number | null) => (m == null ? "—" : m < 60 ? `${m} 分` : m < 60 * 48 ? `${Math.round(m / 6) / 10} 時間` : `${Math.round(m / 144) / 10} 日`);

/** The mean of each point and the ones before it, up to `w` points. */
export const rolling = (xs: number[], w = 3) => xs.map((_, i) => {
  const win = xs.slice(Math.max(0, i - w + 1), i + 1);
  return win.reduce((a, b) => a + b, 0) / win.length;
});

/** One measure over finished articles, oldest first: a dot per article and the rolling mean. */
function TrendChart(props: { title: string; note: string; points: { label: string; date: string; value: number }[]; format: (v: number) => string; max?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = props.points;
  if (pts.length < 2) return null;
  const W = 640;
  const H = 180;
  const L = 72;
  const R = 12;
  const T = 12;
  const B = 26;
  const top = props.max ?? (Math.max(...pts.map((p) => p.value)) * 1.1 || 1);
  const x = (i: number) => L + (i * (W - L - R)) / (pts.length - 1);
  const y = (v: number) => T + (1 - Math.min(v, top) / top) * (H - T - B);
  const avg = rolling(pts.map((p) => p.value));
  const ticks = [0, top / 2, top];
  const h = hover == null ? null : pts[hover];
  return (
    <div className="trend">
      <div className="trend-head">
        <strong>{props.title}</strong> <span className="muted">{props.note}</span>
      </div>
      <div className="trend-plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={props.title} onMouseLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="grid" />
              <text x={L - 6} y={y(t) + 4} textAnchor="end" className="axis">
                {props.format(t)}
              </text>
            </g>
          ))}
          <text x={L} y={H - 6} className="axis">{pts[0].date}</text>
          <text x={W - R} y={H - 6} textAnchor="end" className="axis">{pts[pts.length - 1].date}</text>
          {hover != null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} className="cross" />}
          <polyline points={avg.map((v, i) => `${x(i)},${y(v)}`).join(" ")} className="avg" />
          {pts.map((p, i) => (
            <circle key={i} cx={x(i)} cy={y(p.value)} r={hover === i ? 5.5 : 4} className="dot" />
          ))}
          {pts.map((_, i) => (
            <rect
              key={i}
              x={x(i) - (W - L - R) / (pts.length - 1) / 2}
              y={0}
              width={(W - L - R) / (pts.length - 1)}
              height={H}
              fill="transparent"
              onMouseEnter={() => setHover(i)}
            />
          ))}
        </svg>
        {h && (
          <div className="trend-tip" style={{ left: `${(x(hover!) / W) * 100}%` }}>
            <div className="muted">{h.date}</div>
            <div>{h.label}</div>
            <div>
              <strong>{props.format(h.value)}</strong> <span className="muted">（直近 3 件の平均 {props.format(avg[hover!])}）</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Whether the burden is going down: the latest articles against the first ones. */
function TrendSummary({ values, format, what }: { values: number[]; format: (v: number) => string; what: string }) {
  if (values.length < 4) return null;
  const k = Math.min(5, Math.floor(values.length / 2));
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const first = mean(values.slice(0, k));
  const last = mean(values.slice(-k));
  const down = last < first;
  return (
    <span className={`badge ${down ? "ok" : "warn"}`}>
      {what}：最初の {k} 件 {format(first)} → 直近 {k} 件 {format(last)} {down ? "↓ 減っています" : last > first ? "↑ 増えています" : "変わらず"}
    </span>
  );
}

/** Proofreading burden of finished articles, and where learning stands (Phase 7-D). */
function Breakdown({ title, groups, name }: { title: string; groups: Group[]; name: (key: string) => string }) {
  return (
    <>
      <h3>{title}</h3>
      <table>
        <thead>
          <tr>
            <th></th>
            <th>件数</th>
            <th>書き換えた割合（平均）</th>
            <th>かかった時間（中央値）</th>
            <th>部分修正の採用</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.key}>
              <td>{name(g.key)}</td>
              <td>{g.n}</td>
              <td>{g.edit_distance == null ? "—" : `${Math.round(g.edit_distance * 100)}%`}</td>
              <td>{duration(g.proofread_minutes)}</td>
              <td>{g.revisions_kept == null ? "—" : `${Math.round(g.revisions_kept * 100)}%`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** 校正の記録: the burden of finished articles, broken down, and the sync with learning. */
export function BurdenPage() {
  const profile = useApi<Profile>("/profile");
  const mode = (k: string) => (k === "auto" ? "自動で選んだ" : profile.data?.clusters.find((c) => String(c.index) === k)?.name ?? `モード ${k}`);
  return (
    <>
      <h1>校正の記録</h1>
      <Burden mode={mode} />
    </>
  );
}

/** 学習成果物: the artifact in use and its writing modes. */
export function ArtifactPage() {
  const profile = useApi<Profile>("/profile");
  return (
    <>
      <h1>学習成果物</h1>
      {profile.error?.status === 404 ? (
        <p className="muted">有効な成果物がありません。手元で `bw deploy` と `bw remote activate` を実行してください。</p>
      ) : (
        <Err error={profile.error} />
      )}
      {profile.data && (
        <>
          <p>
            {profile.data.artifact_id}
            <span className="muted">
              （プロファイル {profile.data.profile_id}、記事 {profile.data.articles} 件、今の時期 {profile.data.current_era}）
            </span>
          </p>
          <p className="muted">新しい下書きはこの版で書きます。書きかけの下書きは、作ったときの版のままです。切り替えは手元の `bw remote activate` で行います。</p>
          <h2>評価：通常の LLM と比べて</h2>
          <EvaluationView activeId={profile.data.artifact_id} />
          <h2>書き方のモード</h2>
          {profile.data.clusters.map((c) => (
            <p key={c.index}>
              <strong>{c.name}</strong> <span className="muted">（{c.size} 記事）</span>
              <br />
              <span className="muted">{c.description}</span>
            </p>
          ))}
          <h2>校正から分かった好み：候補と承認</h2>
          <PreferenceReview modes={profile.data.clusters} eras={profile.data.eras ?? []} />
          <h2>この成果物に入っている好み</h2>
          {!profile.data.preferences?.length ? (
            <p className="muted">この版には、承認した好みがまだありません。手元で `bw learn-feedback` のあと `bw preference approve` で承認し、書き出すと入ります。</p>
          ) : (
            <>
              <p className="muted">
                本人が承認したもの。範囲のあるものは、そのモード・時期で書くときだけ使います。範囲は手元の `bw preference scope ID --mode N --era 2022-2026` で変えます。
              </p>
              <table>
                <thead>
                  <tr>
                    <th>好み</th>
                    <th>使う範囲</th>
                  </tr>
                </thead>
                <tbody>
                  {profile.data.preferences.map((p, i) => (
                    <tr key={i}>
                      <td>{p.text}</td>
                      <td className="muted">
                        {p.mode === null && p.era === null
                          ? "すべての記事"
                          : [
                              p.mode !== null ? `モード「${profile.data!.clusters.find((c) => c.index === p.mode)?.name ?? p.mode}」` : null,
                              p.era !== null ? `${p.era} の記事` : null,
                            ]
                              .filter(Boolean)
                              .join("・")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </>
  );
}

type Row = MetricsView["drafts"][number];
const points = (rows: Row[], f: (m: Metrics) => number | null) =>
  rows
    .filter((d) => f(d.metrics!) != null)
    .map((d) => ({ label: d.title ?? d.theme, date: new Date(d.completed_at).toLocaleDateString("ja-JP"), value: f(d.metrics!)! }));
const trendOf = (rows: Row[], f: (m: Metrics) => number | null) => points(rows, f).map((p) => p.value);

function Burden({ mode }: { mode: (key: string) => string }) {
  const m = useApi<MetricsView>("/metrics");
  if (m.error) return <Err error={m.error} />;
  if (!m.data) return null;
  const rows = m.data.drafts.filter((d) => d.metrics);
  const ms = rows.map((d) => d.metrics!);
  const dist = ms.filter((x) => x.edit_distance != null).map((x) => x.edit_distance!);
  const revs = ms.reduce((a, x) => a + x.revisions, 0);
  // a draft run in one go took its first plan and outline without a choice: leave it out of those
  const picked = rows.filter((d) => !d.batch).map((d) => d.metrics!);
  return (
    <>
      <h2>完成した記事</h2>
      {!rows.length ? (
        <p className="muted">完成にした記事がまだありません。記事を「完成」にすると、ここに出ます。</p>
      ) : (
        <>
          <p>
            完成 {rows.length} 件 ・ 書き換えた割合 平均 {dist.length ? `${Math.round((dist.reduce((a, b) => a + b, 0) / dist.length) * 100)}%` : "—"} ・ 企画の初回採用{" "}
            {pct(picked.filter((x) => x.plan_first).length, picked.length)} ・ 構成の初回採用 {pct(picked.filter((x) => x.outline_first).length, picked.length)} ・ タイトルそのまま{" "}
            {pct(ms.filter((x) => x.title_kept).length, ms.length)} ・ 部分修正の採用 {pct(ms.reduce((a, x) => a + x.revisions_kept, 0), revs)}
          </p>
          <p className="muted">書き換えた割合は、AI が最初に書いた本文から完成した本文までに変えた文字の割合（編集距離）。小さいほど直さずに済んでいます。</p>
          <h2>推移</h2>
          {rows.length < 2 ? (
            <p className="muted">完成した記事が 2 件以上になると、校正の手間が減っているかをグラフで見られます。</p>
          ) : (
            <>
              <p className="row">
                <TrendSummary what="書き換えた割合" values={trendOf(rows, (x) => x.edit_distance)} format={(v) => `${Math.round(v * 100)}%`} />
                <TrendSummary what="かかった時間" values={trendOf(rows, (x) => x.proofread_minutes)} format={(v) => duration(Math.round(v))} />
              </p>
              <TrendChart
                title="書き換えた割合"
                note="完成した記事ごと（点）と、直近 3 件の平均（線）。下がるほど直さずに済んでいます"
                points={points(rows, (x) => x.edit_distance)}
                format={(v) => `${Math.round(v * 100)}%`}
                max={1}
              />
              <TrendChart
                title="かかった時間"
                note="本文ができてから完成にするまで"
                points={points(rows, (x) => x.proofread_minutes)}
                format={(v) => duration(Math.round(v))}
              />
            </>
          )}
          <h2>記事ごと</h2>
          <table>
            <thead>
              <tr>
                <th>完成</th>
                <th>記事</th>
                <th>書き換えた割合</th>
                <th>字数</th>
                <th>かかった時間</th>
                <th>版の数</th>
                <th>部分修正（採用／全部）</th>
                <th>本人らしさ</th>
                <th>題材の難しさ</th>
              </tr>
            </thead>
            <tbody>
              {[...rows].reverse().map((d) => (
                <tr key={d.id}>
                  <td className="muted">{new Date(d.completed_at).toLocaleDateString("ja-JP")}</td>
                  <td>
                    <a href={`#/drafts/${d.id}`}>{d.title ?? d.theme}</a>
                    {d.learning_excluded && <span className="muted">（学習に使わない）</span>}
                  </td>
                  <td>{d.metrics!.edit_distance == null ? "—" : `${Math.round(d.metrics!.edit_distance * 100)}%`}</td>
                  <td>{d.metrics!.body_chars}</td>
                  <td>{duration(d.metrics!.proofread_minutes)}</td>
                  <td>{d.metrics!.steps + 1}</td>
                  <td>
                    {d.metrics!.revisions_kept}／{d.metrics!.revisions}
                  </td>
                  <td>{d.rating == null ? <a className="muted" href={`#/drafts/${d.id}/finish`}>未評価</a> : `${d.rating} / 5`}</td>
                  <td>{d.difficulty == null ? <a className="muted" href={`#/drafts/${d.id}/finish`}>未設定</a> : DIFFICULTY_LABELS[d.difficulty]}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2>内訳</h2>
          <p className="muted">完成した記事が増えると、どんな記事で直す手間がかかっているか、成果物を変えて減ったかが分かります。</p>
          <Breakdown title="本文の長さ別" groups={m.data.by.length} name={(k) => k} />
          <Breakdown title="題材の難しさ別" groups={m.data.by.difficulty ?? []} name={(k) => (k === "none" ? "未設定" : DIFFICULTY_LABELS[Number(k)])} />
          <Breakdown title="書き進め方別" groups={m.data.by.flow ?? []} name={(k) => (k === "batch" ? "まとめて作った" : "1 段階ずつ")} />
          <Breakdown title="書き方のモード別" groups={m.data.by.mode} name={mode} />
          <Breakdown title="学習成果物の版別" groups={m.data.by.artifact} name={(k) => (k === "none" ? "—" : k)} />
        </>
      )}
      <h2>学習との同期</h2>
      <p>
        手元が最後に取り込んだ日時 {when(m.data.sync.acked_at)} ・ まだ取り込んでいない記録 {m.data.sync.pending} 件 ・ 使っている成果物 {m.data.active_artifact ?? "なし"}
      </p>
      <Scheduled sync={m.data.sync} />
    </>
  );
}

const STALE_MS = 2 * 24 * 3600 * 1000;
const STEP_NAMES = { pull: "取り込み", learn: "好みの候補づくり", screen: "画面との同期" } as const;

function stepText(name: keyof typeof STEP_NAMES, s: Step): string {
  if (!s.ok) return `失敗（${s.error ?? "理由不明"}）`;
  if (s.skipped) return "しなかった";
  if (name === "pull") return `${s.added ?? 0} 件`;
  if (name === "learn") return `${s.read ?? 0} 記事を読んだ` + (s.waiting ? `・残り ${s.waiting} 記事は次回` : "") + (s.created ? `・新しい候補 ${s.created}` : "");
  return `決定の反映 ${s.applied ?? 0}` + (s.failed ? `（反映できず ${s.failed}）` : "") + `・候補 ${s.pushed ?? 0} を送った`;
}

/** The local side's scheduled rounds (`bw cycle`, ADR 0019): when it last ran, and whether it worked. */
function Scheduled({ sync }: { sync: MetricsView["sync"] }) {
  const run = sync.last_run;
  if (!run) {
    return (
      <p className="muted">
        手元の定期実行はまだ記録がありません。手元で `bw schedule install --url {location.origin}` を実行すると、毎日、取り込み・好みの候補づくり・画面との同期を行い、結果をここに出します（手動なら `bw cycle`）。
      </p>
    );
  }
  const stale = !sync.last_ok_at || Date.now() - new Date(sync.last_ok_at).getTime() > STALE_MS;
  return (
    <>
      <p>
        手元の定期実行：最後 {when(run.finished_at)}{" "}
        <span className={`badge ${run.ok ? "" : "warn"}`}>{run.ok ? "成功" : "失敗あり"}</span>
        {run.pending_preferences ? (
          <>
            {" "}
            ・ <a href="#/artifact">承認待ちの好み {run.pending_preferences} 件</a>
          </>
        ) : null}
      </p>
      {stale && (
        <p className="issues">
          {sync.last_ok_at ? `${when(sync.last_ok_at)} から` : "まだ一度も"}成功していません。手元の Mac が眠ったままか、エラーが続いているかもしれません。手元で `bw schedule status` とログを確かめてください。
        </p>
      )}
      <ul className="muted">
        {(Object.keys(STEP_NAMES) as (keyof typeof STEP_NAMES)[])
          .filter((k) => run.steps[k])
          .map((k) => (
            <li key={k}>
              {STEP_NAMES[k]}：{stepText(k, run.steps[k]!)}
            </li>
          ))}
      </ul>
    </>
  );
}

const NEXT: Record<string, string> = { plan: "企画を決める", outline: "構成を決める", body: "本文を書く・直す", proofread: "仕上げて完成へ", done: "見る" };

/**
 * The shortest way in: a theme in one line, and the draft goes on to its body by itself (the batch
 * mode, ADR 0020). The author starts from proofreading; the plan and outline can be redone later.
 */
function QuickStart() {
  const [theme, setTheme] = useState("");
  const [memo, setMemo] = useState("");
  const [more, setMore] = useState(false);
  const act = useAction();
  const start = (batch: boolean) =>
    act.run(async () => {
      const d = await api<{ id: string }>("/drafts", { body: { theme: theme.trim(), ...(memo.trim() ? { memo: memo.trim() } : {}) } });
      if (!batch) return go(`/drafts/${d.id}`);
      await api(`/drafts/${d.id}/run`, { body: {} }).catch(() => null); // the draft page shows where it stopped
      go(`/drafts/${d.id}/body`);
    });
  return (
    <form
      className="card quick"
      onSubmit={(e) => {
        e.preventDefault();
        if (theme.trim()) start(true);
      }}
    >
      <label htmlFor="quick-theme">
        <strong>何について書きますか？</strong> <span className="muted">テーマを 1 行書くと、企画・構成・本文までまとめて作ります。あとは直すだけです。</span>
      </label>
      <div className="row">
        <input id="quick-theme" value={theme} onChange={(e) => setTheme(e.target.value)} placeholder="例：週末に近所の川沿いを歩いた" disabled={act.busy} />
        <button className="primary" disabled={act.busy || !theme.trim()}>
          {act.busy ? "本文を作っています…" : "本文まで作る"}
        </button>
      </div>
      {more ? (
        <textarea rows={3} value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="書きたいこと・あったことのメモ（箇条書きでも、書きかけの文でも）" disabled={act.busy} />
      ) : (
        <button type="button" className="link" onClick={() => setMore(true)}>
          ＋ メモを添える
        </button>
      )}
      <div className="row muted">
        {act.busy ? (
          <span>企画 → 構成 → 本文の順に作っています。1 分ほどかかります。</span>
        ) : (
          <>
            <span>1 段階ずつ確かめたいときは</span>
            <button type="button" className="link" disabled={!theme.trim()} onClick={() => start(false)}>
              企画から始める
            </button>
            <span>／ 目的・読者・参考記事も決めるなら</span>
            <a href="#/new">詳しく書いて始める</a>
          </>
        )}
      </div>
      <Err error={act.error} />
    </form>
  );
}

export function Dashboard() {
  const drafts = useApi<{ drafts: DraftItem[] }>("/drafts");
  const list = drafts.data?.drafts ?? [];
  const writing = list.filter((d) => d.stage !== "done");
  const finished = list.filter((d) => d.stage === "done");
  const items = (rows: DraftItem[]) => (
    <div className="draft-list">
      {rows.map((d) => (
        <a key={d.id} className="draft-item" href={`#/drafts/${d.id}`}>
          <span className="title">{d.theme}</span>
          <span className={`badge ${d.stage === "done" ? "ok" : ""}`}>{STAGE_LABELS[d.stage] ?? d.stage}</span>
          <span className="muted">{new Date(d.updated_at).toLocaleDateString("ja-JP")}</span>
          <span className="go">{NEXT[d.stage] ?? "開く"} →</span>
        </a>
      ))}
    </div>
  );
  return (
    <>
      <div className="page-head">
        <h1>記事一覧</h1>
        <a className="button primary big" href="#/new">
          ＋ 新しい下書き
        </a>
      </div>
      <QuickStart />
      <Err error={drafts.error} />
      <h2>執筆中</h2>
      {drafts.data && !writing.length ? (
        <div className="empty">
          <p>執筆中の下書きはありません。</p>
          <a className="button primary" href="#/new">
            新しい下書きを始める
          </a>
        </div>
      ) : (
        items(writing)
      )}
      {finished.length > 0 && (
        <>
          <h2>完成</h2>
          {items(finished)}
        </>
      )}
    </>
  );
}
