import { STAGE_LABELS } from "../api.ts";
import { Err, useApi } from "../hooks.tsx";

interface Profile {
  artifact_id: string;
  profile_id: string;
  current_era: string;
  articles: number;
  clusters: { index: number; name: string; description: string; size: number }[];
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
  drafts: { id: string; theme: string; title: string | null; completed_at: string; learning_excluded: boolean; metrics: Metrics | null }[];
  sync: { cursor: number; pulled_at: string | null; acked_at: string | null; pending: number };
  by: { length: Group[]; mode: Group[]; artifact: Group[] };
  active_artifact: string | null;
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
          <h2>書き方のモード</h2>
          {profile.data.clusters.map((c) => (
            <p key={c.index}>
              <strong>{c.name}</strong> <span className="muted">（{c.size} 記事）</span>
              <br />
              <span className="muted">{c.description}</span>
            </p>
          ))}
        </>
      )}
    </>
  );
}

function Burden({ mode }: { mode: (key: string) => string }) {
  const m = useApi<MetricsView>("/metrics");
  if (m.error) return <Err error={m.error} />;
  if (!m.data) return null;
  const rows = m.data.drafts.filter((d) => d.metrics);
  const ms = rows.map((d) => d.metrics!);
  const dist = ms.filter((x) => x.edit_distance != null).map((x) => x.edit_distance!);
  const revs = ms.reduce((a, x) => a + x.revisions, 0);
  return (
    <>
      <h2>完成した記事</h2>
      {!rows.length ? (
        <p className="muted">完成にした記事がまだありません。記事を「完成」にすると、ここに出ます。</p>
      ) : (
        <>
          <p>
            完成 {rows.length} 件 ・ 書き換えた割合 平均 {dist.length ? `${Math.round((dist.reduce((a, b) => a + b, 0) / dist.length) * 100)}%` : "—"} ・ 企画の初回採用{" "}
            {pct(ms.filter((x) => x.plan_first).length, ms.length)} ・ 構成の初回採用 {pct(ms.filter((x) => x.outline_first).length, ms.length)} ・ タイトルそのまま{" "}
            {pct(ms.filter((x) => x.title_kept).length, ms.length)} ・ 部分修正の採用 {pct(ms.reduce((a, x) => a + x.revisions_kept, 0), revs)}
          </p>
          <p className="muted">書き換えた割合は、AI が最初に書いた本文から完成した本文までに変えた文字の割合（編集距離）。小さいほど直さずに済んでいます。</p>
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
                </tr>
              ))}
            </tbody>
          </table>
          <h2>内訳</h2>
          <p className="muted">完成した記事が増えると、どんな記事で直す手間がかかっているか、成果物を変えて減ったかが分かります。</p>
          <Breakdown title="本文の長さ別" groups={m.data.by.length} name={(k) => k} />
          <Breakdown title="書き方のモード別" groups={m.data.by.mode} name={mode} />
          <Breakdown title="学習成果物の版別" groups={m.data.by.artifact} name={(k) => (k === "none" ? "—" : k)} />
        </>
      )}
      <h2>学習との同期</h2>
      <p>
        手元が最後に取り込んだ日時 {when(m.data.sync.acked_at)} ・ まだ取り込んでいない記録 {m.data.sync.pending} 件 ・ 使っている成果物 {m.data.active_artifact ?? "なし"}
      </p>
      <p className="muted">手元で `bw pull-feedback` を実行すると取り込みます。</p>
    </>
  );
}

const NEXT: Record<string, string> = { plan: "企画を決める", outline: "構成を決める", body: "本文を書く・直す", proofread: "仕上げて完成へ", done: "見る" };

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
