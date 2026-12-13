// How an artifact compares with a plain LLM (ROADMAP Phase 7-D 評価画面): the aggregates in its
// evaluation.json, made locally (`bw evaluate`, `bw judge`, `bw blind-import`,
// `bw compare-profiles`). No held-out article reaches the service, only these numbers.

import { useState } from "react";
import { Err, useApi } from "../hooks.tsx";

interface Evaluation {
  profile_id: string;
  stats: { split: string; tasks: number; created_at: string; distance: Record<string, number> }[];
  judge: { split: string; kind: string; tasks: number; created_at: string; overall: Record<string, number | null>; first: Record<string, number> }[];
  comparisons: { id: string; candidate_id: string; baseline_id: string; verdict: string; created_at: string; win: number | null; tasks: number }[];
  release_checks: { created_at: string; passed: boolean | null }[];
}
interface Row {
  id: string;
  status: string;
  profile_id: string | null;
  created_at: string;
  activated_at: string | null;
  evaluation: Evaluation | null;
}

const BASELINE = "plain_llm";
const REFERENCE = "human_other";
const CONDITIONS: Record<string, string> = {
  plain_llm: "通常の LLM（ベースライン）",
  rag_only: "過去記事を参照するだけ",
  profile_rag: "文体プロファイル＋過去記事",
  profile_rag_mode: "＋書き方のモードを指定",
  staged: "企画→構成→本文の段階生成（このサービス）",
  staged_pref: "段階生成＋承認した好み",
  human_other: "本人の別の記事どうし（目安）",
};
const SPLITS: Record<string, string> = { validation: "検証記事", train_loo: "学習記事（1 記事ずつ除いて）", test: "最終テスト" };
const VERDICT: Record<string, [string, string]> = {
  better: ["良くなった", "ok"],
  same: ["変わらない", ""],
  worse: ["悪くなった", "bad"],
  incomplete: ["途中まで", "warn"],
};
const name = (c: string) => CONDITIONS[c] ?? c;
const date = (t: string) => new Date(t).toLocaleDateString("ja-JP");
const latest = <T extends { created_at: string }>(xs: T[]) => [...xs].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));

/** One measure across conditions: a bar per condition, the baseline and the reference marked. */
function Bars(props: { values: Record<string, number | null>; max: number; format: (v: number) => string; lowerIsBetter?: boolean }) {
  const entries = Object.entries(props.values).filter(([, v]) => v !== null) as [string, number][];
  entries.sort(([a, x], [b, y]) => (a === REFERENCE ? 1 : b === REFERENCE ? -1 : props.lowerIsBetter ? x - y : y - x));
  const best = entries.filter(([c]) => c !== REFERENCE && c !== BASELINE)[0]?.[0];
  return (
    <table className="bars">
      <tbody>
        {entries.map(([c, v]) => (
          <tr key={c} className={c === BASELINE ? "baseline" : c === REFERENCE ? "reference" : c === best ? "best" : ""}>
            <td className="bar-name">{name(c)}</td>
            <td className="bar-cell">
              <div className="bar" style={{ width: `${Math.max(2, Math.min(100, (v / props.max) * 100))}%` }} />
            </td>
            <td className="bar-value">{props.format(v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface Rating {
  n: number;
  mean: number;
  counts: number[];
}

/** 本人らしさ the author gave finished articles, per artifact they were written with. */
function Ratings({ ratings, rows, current }: { ratings: Record<string, Rating>; rows: Row[]; current: string }) {
  const ids = [...rows.map((x) => x.id).filter((id) => ratings[id]), ...Object.keys(ratings).filter((id) => !rows.some((x) => x.id === id))];
  return (
    <>
      <h3>実際の記事での本人らしさ</h3>
      <p className="muted">完成した記事に本人が付けた「本人らしさ」（1〜5）を、書いたときの成果物ごとに集計したものです。</p>
      {ids.length ? (
        <table>
          <thead>
            <tr>
              <th>成果物</th>
              <th>平均</th>
              <th>件数</th>
              <th>内訳（1〜5）</th>
            </tr>
          </thead>
          <tbody>
            {ids.map((id) => {
              const x = ratings[id];
              const top = Math.max(...x.counts, 1);
              return (
                <tr key={id} className={id === current ? "current" : ""}>
                  <td>
                    <code>{id}</code>
                    {id === current && <span className="muted">（表示中）</span>}
                  </td>
                  <td>
                    <b>{x.mean.toFixed(2)}</b> / 5
                  </td>
                  <td>{x.n}</td>
                  <td>
                    <span className="rating-dist" title={x.counts.map((c, i) => `${i + 1}: ${c} 件`).join("、")}>
                      {x.counts.map((c, i) => (
                        <i key={i} style={{ height: `${(c / top) * 100}%`, opacity: c ? 1 : 0.15 }} />
                      ))}
                    </span>
                    <span className="muted"> {x.counts.join(" / ")}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="muted">まだありません。記事を完成にすると、完成ページで「本人らしさ」を付けられます。</p>
      )}
    </>
  );
}

export function EvaluationView({ activeId }: { activeId: string }) {
  const r = useApi<{ artifacts: Row[]; ratings: Record<string, Rating> }>("/evaluation");
  const [picked, setPicked] = useState<string | null>(null);
  if (r.error) return <Err error={r.error} />;
  if (!r.data) return <p className="muted">読み込んでいます…</p>;
  const rows = r.data.artifacts;
  const row = rows.find((x) => x.id === (picked ?? activeId)) ?? rows[0];
  const ev = row?.evaluation;
  if (!row || !ev)
    return (
      <>
        <p className="muted">この成果物には評価の記録がありません。</p>
        <Ratings ratings={r.data.ratings ?? {}} rows={rows} current={row?.id ?? activeId} />
      </>
    );
  const stats = latest(ev.stats);
  const llm = latest(ev.judge.filter((j) => j.kind !== "human"));
  const human = latest(ev.judge.filter((j) => j.kind === "human"));
  const s = stats.find((x) => x.split === "validation") ?? stats[0];
  const base = s?.distance[BASELINE];
  const ours = s ? Object.entries(s.distance).filter(([c]) => c !== BASELINE && c !== REFERENCE).sort(([, a], [, b]) => a - b)[0] : undefined;
  return (
    <>
      {rows.length > 1 && (
        <p className="row">
          <span className="muted">見る成果物</span>
          <select value={row.id} onChange={(e) => setPicked(e.target.value)} style={{ width: "auto" }}>
            {rows.map((x) => (
              <option key={x.id} value={x.id}>
                {x.id}（{date(x.created_at)}・{x.status === "active" ? "使用中" : x.status === "staged" ? "未使用" : "以前の版"}）
              </option>
            ))}
          </select>
        </p>
      )}
      {base !== undefined && ours && (
        <p>
          <span className="badge ok">
            {name(ours[0])}は、通常の LLM より文体の距離が {Math.round((1 - ours[1] / base) * 100)}% 小さい
          </span>{" "}
          <span className="muted">（{SPLITS[s.split] ?? s.split} {s.tasks} 件）</span>
        </p>
      )}
      <p className="muted">
        手元で、本人の記事と同じ依頼から各方式で書き直させ、元の記事と比べた結果です。記事の本文はサービスに送らず、集計した数字だけが成果物に入っています。
      </p>

      <h3>文体の近さ</h3>
      <p className="muted">元の記事との文体の距離（文の長さ・語尾・漢字の割合などの差）。短いほど本人に近い。「本人の別の記事どうし」が、本人でもこれくらいは違うという目安です。</p>
      {stats.length ? (
        stats.slice(0, 2).map((x) => (
          <div key={x.split + x.created_at} className="eval-block">
            <div className="muted">
              {SPLITS[x.split] ?? x.split}・{x.tasks} 件・{date(x.created_at)}
            </div>
            <Bars values={x.distance} max={Math.max(...Object.values(x.distance))} format={(v) => v.toFixed(2)} lowerIsBetter />
          </div>
        ))
      ) : (
        <p className="muted">まだ測っていません（手元で `bw evaluate`）。</p>
      )}

      <h3>AI による採点</h3>
      <p className="muted">どれが書いたものか伏せて、「この書き手本人が書いたと信じられるか」を 1〜5 点で採点させた平均と、1 位になった割合。</p>
      {llm.length ? (
        <div className="eval-block">
          <div className="muted">
            {SPLITS[llm[0].split] ?? llm[0].split}・{llm[0].tasks} 件・{date(llm[0].created_at)}
          </div>
          <Bars values={llm[0].overall} max={5} format={(v) => `${v.toFixed(2)} 点`} />
          <Bars values={llm[0].first} max={1} format={(v) => `1 位 ${Math.round(v * 100)}%`} />
        </div>
      ) : (
        <p className="muted">まだ採点していません（手元で `bw judge`）。</p>
      )}

      <h3>本人による評価</h3>
      {human.length ? (
        <div className="eval-block">
          <div className="muted">
            {human[0].tasks} 件・{date(human[0].created_at)}
          </div>
          <Bars values={human[0].overall} max={5} format={(v) => `${v.toFixed(2)} 点`} />
          <Bars values={human[0].first} max={1} format={(v) => `1 位 ${Math.round(v * 100)}%`} />
        </div>
      ) : (
        <p className="muted">
          まだありません。手元で <code>bw blind-export</code> を実行すると、どれが AI か伏せた比較ページができます。本人が順位を付けて保存し、<code>bw blind-import</code> で取り込むと、次に書き出す成果物から、ここに出ます。
        </p>
      )}

      <Ratings ratings={r.data.ratings ?? {}} rows={rows} current={row.id} />

      {ev.comparisons.length > 0 && (
        <>
          <h3>前のプロファイルとの比較</h3>
          <table>
            <thead>
              <tr>
                <th>日付</th>
                <th>結果</th>
                <th>新しい側が勝った割合</th>
                <th>件数</th>
              </tr>
            </thead>
            <tbody>
              {latest(ev.comparisons).map((c) => {
                const [label, tone] = VERDICT[c.verdict] ?? [c.verdict, ""];
                return (
                  <tr key={c.id}>
                    <td className="muted">{date(c.created_at)}</td>
                    <td>
                      {c.candidate_id === ev.profile_id ? "この版は、前の版と比べて " : "別の案を試したら、この版と比べて "}
                      <span className={`badge ${tone}`}>{label}</span>
                      {c.candidate_id !== ev.profile_id && c.verdict === "worse" && <span className="muted">（この版を使い続けた）</span>}
                    </td>
                    <td>{c.win == null ? "—" : `${Math.round(c.win * 100)}%`}</td>
                    <td>{c.tasks}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
