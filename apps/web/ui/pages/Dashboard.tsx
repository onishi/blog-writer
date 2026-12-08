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
