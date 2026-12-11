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
  active_artifact: string | null;
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");
const when = (t: string | null) => (t ? new Date(t).toLocaleString("ja-JP") : "まだ");
const duration = (m: number | null) => (m == null ? "—" : m < 60 ? `${m} 分` : m < 60 * 48 ? `${Math.round(m / 6) / 10} 時間` : `${Math.round(m / 144) / 10} 日`);

/** Proofreading burden of finished articles, and where learning stands (Phase 7-D). */
function Burden() {
  const m = useApi<MetricsView>("/metrics");
  if (m.error) return <Err error={m.error} />;
  if (!m.data) return null;
  const rows = m.data.drafts.filter((d) => d.metrics);
  const ms = rows.map((d) => d.metrics!);
  const dist = ms.filter((x) => x.edit_distance != null).map((x) => x.edit_distance!);
  const revs = ms.reduce((a, x) => a + x.revisions, 0);
  return (
    <>
      <h2>校正の負担</h2>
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

export function Dashboard() {
  const profile = useApi<Profile>("/profile");
  const drafts = useApi<{ drafts: DraftItem[] }>("/drafts");
  return (
    <>
      <h1>ダッシュボード</h1>
      <h2>執筆中の記事</h2>
      <Err error={drafts.error} />
      {drafts.data && !drafts.data.drafts.length && (
        <p className="muted">
          まだありません。<a href="#/new">新しい下書き</a>から始めます。
        </p>
      )}
      <table>
        <tbody>
          {drafts.data?.drafts.map((d) => (
            <tr key={d.id}>
              <td>
                <a href={`#/drafts/${d.id}`}>{d.theme}</a>
              </td>
              <td>{STAGE_LABELS[d.stage] ?? d.stage}</td>
              <td className="muted">{new Date(d.updated_at).toLocaleString("ja-JP")}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <Burden />

      <h2>使っている学習成果物</h2>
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
          <h3>書き方のモード</h3>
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
