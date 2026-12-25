import { createContext, useContext, useEffect, useState } from "react";
import { blockAt, chapterRange, headingLevel, joinBlocks, moveTarget, spliceBlocks, splitBlocks } from "../../../../packages/writing-engine/blocks.ts";
import { type BlockOp, diffBlocks } from "../../../../packages/writing-engine/diff.ts";
import { toHatena } from "../../../../packages/writing-engine/hatena.ts";
import { MarkdownBlock } from "../Markdown.tsx";
import { api, ASPECTS, DIFFICULTY_LABELS, type Pick, picks, seenDrafts, STAGE_LABELS } from "../api.ts";
import { Err, useAction, useApi } from "../hooks.tsx";
import { type Format, FORMATS, useSettings } from "../settings.tsx";
import { BriefForm, type BriefValue, MemoField } from "./BriefForm.tsx";

type Kind = "plan" | "outline" | "body";
interface Plan {
  title: string;
  angle: string;
  claim: string;
}
interface Section {
  heading: string;
  role: string;
  points: string[];
  length: number;
  refs?: [string, string[]][]; // 章単位の参考記事
}
interface Version {
  id: string;
  kind: Kind;
  status: "proposed" | "rejected";
  approved: boolean;
  stale: "brief" | "upstream" | "upstream_stale" | null;
  content: any;
  parent_id: string | null;
  revision: Revision | null;
  moved: boolean;
  locked_blocks: number[];
  block_ids: string[];
  generation_id: string | null;
  created_at: string;
}
interface Revision {
  from: string;
  start: number;
  end: number;
  instruction: string;
}
interface Ref {
  id: string;
  title: string;
  role: string;
  aspects: string[];
  published_at?: string | null;
}
interface Generation {
  id: string;
  kind: Kind;
  artifact_id: string;
  model: string;
  prompt_version: string;
  refs: Ref[];
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number;
  error: string | null;
  created_at: string;
}
interface View {
  id: string;
  stage: string;
  artifact_id: string;
  brief: Omit<BriefValue, "options">;
  options: BriefValue["options"];
  brief_rev: number;
  versions: Version[];
  generations: Generation[];
  approved: { plan: string | null; outline: string | null; body: string | null };
  completed: { body: string; at: string } | null;
  title: string | null;
  title_set: boolean;
  learning_excluded: boolean;
  rating: { score: number; note: string | null; at: string } | null;
  difficulty: number | null;
  hatena?: { configured: boolean; sent: { url: string | null; preview: string | null; at: string } | null };
  updated_at: string;
}

const STALE: Record<string, string> = {
  brief: "依頼を変える前に作ったものです。編集すると、今の依頼の版として作り直せます。",
  upstream: "元にした上流（企画または構成）が、今は承認されていません。今の承認済みのものから出し直すか、元のものを承認し直してください。",
  upstream_stale: "元にした上流（企画または構成）が古くなっています。上流から順に承認し直してください。",
};

const ROLE: Record<string, string> = { related: "関連", cluster: "同じモードの代表", recent: "最新", pinned: "指定" };
const KINDS: Kind[] = ["plan", "outline", "body"];
const MAX_SECTION_REFS = 2;
const MAX_OUTLINE_REFS = 4;

/** Articles a section can refer to (this draft's references and the library picks), and the
 * titles of every article the draft has met. */
const Articles = createContext<{ choices: { id: string; title: string }[]; title: (id: string) => string }>({
  choices: [],
  title: (id) => id,
});

const SECTIONS = [
  ["brief", "依頼・調査"],
  ["plan", "企画"],
  ["outline", "構成"],
  ["body", "本文・校正"],
  ["finish", "完成"],
  ["log", "記録"],
] as const;
type Page = (typeof SECTIONS)[number][0];
const DEFAULT_SECTION: Record<string, Page> = { plan: "plan", outline: "outline", body: "body", proofread: "body", done: "finish" };

export function DraftPage({ id, section }: { id: string; section?: string }) {
  const draft = useApi<View>(`/drafts/${id}`);
  const research = useApi<{ cluster: { name: string; description: string } | null; references: Ref[] }>(`/drafts/${id}/research`);
  const [editingBrief, setEditingBrief] = useState(false);
  const act = useAction();
  const d = draft.data;
  if (draft.error) return <Err error={draft.error} />;
  if (!d) return <p className="muted">読み込み中…</p>;

  seenDrafts.set(id, d.updated_at);
  const apply = (v: View) => draft.setData(v);
  const current = (k: Kind) => d.versions.find((v) => v.kind === k && v.approved && !v.stale);
  const titles = new Map<string, string>();
  for (const r of [...d.generations.flatMap((g) => g.refs), ...(research.data?.references ?? []), ...picks.get()]) titles.set(r.id, r.title);
  const choices = [...new Map([...(research.data?.references ?? []), ...picks.get()].map((r) => [r.id, { id: r.id, title: r.title }])).values()];
  const articles = { choices, title: (aid: string) => titles.get(aid) ?? aid };
  const pinnedPicks: Pick[] = d.options.pinned.map(([pid, aspects]) => ({
    id: pid,
    title: research.data?.references.find((r) => r.id === pid)?.title ?? pid,
    aspects,
  }));

  const has = (k: Kind) => d.versions.some((v) => v.kind === k);
  const open: Record<Page, boolean> = {
    brief: true,
    plan: true,
    outline: !!current("plan") || has("outline"),
    body: !!current("outline") || has("body"),
    finish: d.stage === "proofread" || d.stage === "done",
    log: true,
  };
  const done: Record<Page, boolean> = {
    brief: true,
    plan: !!current("plan"),
    outline: !!current("outline"),
    body: !!current("body"),
    finish: d.stage === "done",
    log: false,
  };
  const want = SECTIONS.find(([k]) => k === section)?.[0];
  const sec: Page = want && open[want] ? want : DEFAULT_SECTION[d.stage] ?? "plan";
  const href = (k: Page) => `#/drafts/${id}/${k}`;
  const next = (k: Page, label: string) =>
    open[k] && (
      <p className="next">
        <a href={href(k)}>{label} →</a>
      </p>
    );

  return (
    <Articles.Provider value={articles}>
      <p className="muted crumbs">
        <a href="#/">← 記事一覧</a>
      </p>
      <h1>{d.title ?? d.brief.theme}</h1>
      <nav className="steps">
        {SECTIONS.filter(([k]) => k !== "log").map(([k, label], i) => (
          <span key={k} style={{ display: "contents" }}>
            {i > 0 && <span className="sep" />}
            {open[k] ? (
              <a href={href(k)} className={`${sec === k ? "now" : ""} ${done[k] && k !== "brief" ? "done" : ""}`}>
                <span className="num">{done[k] && k !== "brief" ? "✓" : i + 1}</span>
                {label}
              </a>
            ) : (
              <span className="off" title="前の段階を決めると開きます">
                <span className="num">{i + 1}</span>
                {label}
              </span>
            )}
          </span>
        ))}
        <a href={href("log")} className={`side ${sec === "log" ? "now" : ""}`} title="生成の記録と、下書きの削除">
          記録
        </a>
      </nav>
      <NextStep view={d} sec={sec} href={href} current={(k) => !!current(k)} />
      <RunAll view={d} onView={apply} />
      <Err error={act.error} />

      {sec === "brief" && (
      <>
      <p className="muted">
        学習成果物 {d.artifact_id} で固定（依頼の版 {d.brief_rev}）
      </p>
      <h2>依頼</h2>
      {editingBrief ? (
        <>
          <p className="muted">依頼を変えると、それまでの企画・構成・本文は「古い」になります（消えません）。</p>
          <BriefForm
            initial={{ ...d.brief, options: d.options }}
            picks={pinnedPicks}
            onPicks={() => {}}
            artifactId={d.artifact_id}
            submit="依頼を変える"
            busy={act.busy}
            onSubmit={(v) =>
              act.run(async () => {
                apply(await api(`/drafts/${id}/brief`, { method: "PUT", body: v }));
                setEditingBrief(false);
                research.reload();
              })
            }
          />
          <button onClick={() => setEditingBrief(false)}>やめる</button>
        </>
      ) : (
        <>
          <p style={{ whiteSpace: "pre-wrap" }}>
            {d.brief.key_points.map((p) => `・${p}`).join("\n") || <span className="muted">（盛り込む内容の指定なし）</span>}
          </p>
          <p className="muted">
            目的：{d.brief.purpose} ／ 読者：{d.brief.audience} ／ 目安 {d.brief.target_length} 字 ／ プロファイル
            {d.options.use_profile ? "あり" : "なし"} ／ 参考記事の年代：
            {d.options.years ? `${d.options.years[0]}〜${d.options.years[1]} 年` : "全期間"}
          </p>
          {d.brief.memo && (
            <details className="memo">
              <summary>下書き・メモ（{[...d.brief.memo].length.toLocaleString()} 字）</summary>
              <pre>{d.brief.memo}</pre>
            </details>
          )}
          <button onClick={() => setEditingBrief(true)}>依頼を変える</button>
        </>
      )}

      <h2>過去記事調査</h2>
      <Err error={research.error} />
      {research.data && (
        <>
          {research.data.cluster && (
            <p>
              書き方のモード：<strong>{research.data.cluster.name}</strong> <span className="muted">{research.data.cluster.description}</span>
            </p>
          )}
          <p className="muted">生成のたびに、次の記事の書き方を参考にさせます（事実は持ち込ませません）。変えたいときは、学習ライブラリで選んでから新しい下書きを作るか、依頼を変えてください。</p>
          <ul>
            {research.data.references.map((r) => (
              <li key={r.id}>
                {r.title} <span className="muted">（{ROLE[r.role] ?? r.role}{r.aspects.length ? `：${r.aspects.map((a) => ASPECTS[a]).join("・")}` : ""}）</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {next("plan", "企画へ")}
      </>
      )}

      {sec === "plan" && (
      <>
      <MemoPanel view={d} onView={apply} onSaved={research.reload} />
      <Stage
        draftId={id}
        kind="plan"
        title="企画・タイトル"
        versions={d.versions}
        ready={null}
        onView={apply}
        render={(c: Plan) => (
          <>
            <h3>{c.title}</h3>
            <div>切り口：{c.angle}</div>
            <div>主張：{c.claim}</div>
          </>
        )}
        Editor={PlanEditor}
      />
      {current("plan") && next("outline", "承認した企画で構成へ")}
      </>
      )}

      {sec === "outline" && (
      <>
      <Stage
        draftId={id}
        kind="outline"
        title="構成"
        versions={d.versions}
        ready={current("plan") ? null : "企画を承認すると作れます。"}
        onView={apply}
        render={(c: { sections: Section[] }) => <OutlineView sections={c.sections} />}
        Editor={OutlineEditor}
      />
      {current("outline") && next("body", "承認した構成で本文へ")}
      </>
      )}

      {sec === "body" && (
      <>
      <Stage
        draftId={id}
        kind="body"
        title="本文"
        versions={d.versions}
        ready={current("outline") ? null : "構成を承認すると書けます。"}
        onView={apply}
        guide={
          <>
            <strong>本文の直し方</strong>
            <ul>
              <li>
                段落を<b>クリックして選び</b>、画面の下に出る欄に指示を書いて「この部分を直す」。続けてクリックすると範囲が広がります。見出しの「章」でその章をまとめて選べます
              </li>
              <li>
                <b>✎</b> で段落を自分で書き換え、<b>🔒</b> で AI に変えさせたくない段落を固定します。<b>↑ ↓</b> で段落を並べ替えます（見出しは章ごと動きます）
              </li>
              <li>
                内容はそのままで書き方だけ変えたいとき（「箇条書きでメモっぽく」など）は<b>「全体の書き方を変える」</b>
              </li>
              <li>
                直した結果は新しい版として上に出ます。よい版の<b>「この本文にする」</b>を押すと、完成へ進めます
              </li>
            </ul>
          </>
        }
        render={(c: { markdown: string }, vid: string) => (
          <BodyView draftId={id} vid={vid} markdown={c.markdown} locked={d.versions.find((v) => v.id === vid)?.locked_blocks ?? []} blockIds={d.versions.find((v) => v.id === vid)?.block_ids ?? []} revision={d.versions.find((v) => v.id === vid)?.revision ?? null} moved={d.versions.find((v) => v.id === vid)?.moved ?? false} parent={d.versions.find((v) => v.id === d.versions.find((x) => x.id === vid)?.parent_id)?.content.markdown ?? null} parentId={d.versions.find((x) => x.id === vid)?.parent_id ?? null} approved={d.approved.body === vid} onView={apply} />
        )}
        Editor={BodyEditor}
      />
      {current("body") && next("finish", "校正が済んだら完成へ")}
      </>
      )}

      {sec === "finish" && <Finish view={d} onView={apply} />}

      {sec === "log" && (
      <>
      <h2>生成の記録</h2>
      <table>
        <thead>
          <tr>
            <th>段階</th>
            <th>日時</th>
            <th>モデル・プロンプト</th>
            <th>参考記事</th>
            <th>トークン（入／出）・時間</th>
          </tr>
        </thead>
        <tbody>
          {d.generations.map((g) => (
            <tr key={g.id}>
              <td>{STAGE_LABELS[g.kind]}</td>
              <td>{new Date(g.created_at).toLocaleString("ja-JP")}</td>
              <td>
                {g.model}
                <br />
                <span className="muted">
                  {g.prompt_version} ・ {g.artifact_id}
                </span>
                {g.error && <div className="error">失敗：{g.error}</div>}
              </td>
              <td>{g.refs.map((r) => r.title).join("、")}</td>
              <td>
                {g.input_tokens ?? "-"} ／ {g.output_tokens ?? "-"} ・ {(g.duration_ms / 1000).toFixed(1)} 秒
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        <button
          onClick={() =>
            act.run(async () => {
              if (!confirm("この下書きと、生成・編集の記録をすべて削除します。元に戻せません。")) return;
              await api(`/drafts/${id}`, { method: "DELETE" });
              location.hash = "/";
            })
          }
        >
          下書きを削除
        </button>
      </p>
      </>
      )}
    </Articles.Provider>
  );
}

const APPROVE: Record<Kind, string> = { plan: "この企画にする", outline: "この構成にする", body: "この本文にする" };
const GEN: Record<Kind, { title: string; help: string; button: string; placeholder: string }> = {
  plan: {
    title: "まず企画を考えます",
    help: "依頼と過去記事から、AI が切り口の違う企画（タイトル・切り口・主張）をいくつか出します。",
    button: "企画案を出す",
    placeholder: "例：もっとくだけた感じで／初心者向けの切り口で",
  },
  outline: {
    title: "企画をもとに構成を作ります",
    help: "見出しと、それぞれの章で書くこと・分量を AI が組み立てます。",
    button: "構成を作る",
    placeholder: "例：章は 3 つくらいに／最後に振り返りを入れて",
  },
  body: {
    title: "構成に沿って本文を書きます",
    help: "あなたの過去記事の書き方で、AI が本文を書きます。書けたら段落ごとに直せます。",
    button: "本文を書く",
    placeholder: "例：です・ます調で／コマンドは省略しないで",
  },
};
const REGEN: Record<Kind, { button: string; help: string }> = {
  plan: { button: "別の案を出す", help: "切り口の違う企画をさらに出します" },
  outline: { button: "構成を作り直す", help: "承認した企画から、別の構成を作ります" },
  body: { button: "本文を作り直す", help: "企画と構成から本文を新しく書きます。今の本文を活かすなら、下の本文で段落を選んで直します" },
};

/** One line for a folded version. */
function summary(v: Version): string {
  const c = v.content;
  const text = v.kind === "plan" ? c.title : v.kind === "outline" ? c.sections.map((x: Section) => x.heading).join(" ／ ") : c.markdown.replace(/^#+\s.*$/gm, "").trim();
  const line = v.revision ? `「${v.revision.instruction}」で部分修正 — ${text}` : text;
  return line.length > 90 ? line.slice(0, 90) + "…" : line;
}

// -- one stage: generate, and the versions with approve / reject / edit -------------------

function Stage(props: {
  draftId: string;
  kind: Kind;
  title: string;
  versions: Version[];
  ready: string | null;
  onView: (v: View) => void;
  render: (content: any, versionId: string) => React.ReactNode;
  Editor: (p: { initial: any; onSave: (c: any) => void; onCancel: () => void; busy: boolean }) => React.ReactNode;
  /** How to use this step, shown once there is something to review. */
  guide?: React.ReactNode;
}) {
  const [regen, setRegen] = useState(false);
  const [note, setNote] = useState("");
  const [count, setCount] = useState(3);
  const [showOld, setShowOld] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const act = useAction();
  const all = props.versions.filter((v) => v.kind === props.kind).reverse();
  const shown = all.filter((v) => showOld || v.approved || (v.status === "proposed" && !v.stale));
  const hidden = all.length - shown.length;
  // open: the approved one and the newest proposal; the others show a line until opened
  const newest = all.find((v) => !v.approved && v.status === "proposed" && !v.stale);
  const [opened, setOpened] = useState<Set<string>>(new Set());
  // plans and outlines are compared side by side: every live proposal is open; bodies are long, so only the newest
  const live = (v: Version) => v.status === "proposed" && !v.stale;
  const autoOpen = (v: Version) => v.approved || v.id === newest?.id || (props.kind !== "body" && live(v));
  // bodies: a list of versions, and only the chosen one in full
  const asList = props.kind === "body";
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => setPicked(null), [all.length]);
  const approvedV = all.find((v) => v.approved);
  // a proposal older than the approved version is a past version, not one waiting for review
  const past = (v: Version) => !!approvedV && !v.approved && v.created_at < approvedV.created_at;
  const waiting = newest && !past(newest) ? newest : undefined;
  const selected = (picked && shown.find((v) => v.id === picked)) || waiting || approvedV || shown[0];
  const isOpen = (v: Version) => (asList ? v.id === selected?.id : autoOpen(v) || opened.has(v.id) || editing === v.id);
  const toggle = (vid: string) => setOpened((o) => new Set(o.has(vid) ? [...o].filter((x) => x !== vid) : [...o, vid]));
  const base = `/drafts/${props.draftId}`;
  const call = (path: string, body: unknown = {}) =>
    act.run(async () => {
      const r = await api(path, { body });
      props.onView(r.draft ?? r);
      return r;
    });

  const generate = () =>
    call(`${base}/${props.kind}/generate`, { note: note || undefined, candidates: props.kind === "plan" ? count : undefined }).then((r) => {
      if (r) setRegen(false);
    });
  const extra = (
    <details className="optional" open={!!note}>
      <summary>
        AI への追加指示 <span className="tag-optional">任意</span>
      </summary>
      <div className="row">
        {props.kind === "plan" && (
          <select value={count} onChange={(e) => setCount(Number(e.target.value))} style={{ width: "auto" }}>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n} 案
              </option>
            ))}
          </select>
        )}
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={GEN[props.kind].placeholder} style={{ flex: 1 }} />
      </div>
    </details>
  );
  const fresh = all.filter((v) => !v.stale && v.status !== "rejected").length === 0;

  return (
    <>
      <h2>{props.title}</h2>
      {props.ready ? (
        <p className="muted">{props.ready}</p>
      ) : fresh ? (
        <div className="card generate-card">
          <strong>{GEN[props.kind].title}</strong>
          <p>{GEN[props.kind].help}</p>
          <button className="primary big" disabled={act.busy} onClick={generate}>
            {act.busy ? "AI が考えています…" : GEN[props.kind].button}
          </button>
          {extra}
        </div>
      ) : !regen ? (
        <p className="regen">
          <button type="button" onClick={() => setRegen(true)}>
            {REGEN[props.kind].button}
          </button>{" "}
          <span className="muted">{REGEN[props.kind].help}</span>
        </p>
      ) : (
        <div className="card">
          <strong>{REGEN[props.kind].button}</strong>
          <span className="muted"> {REGEN[props.kind].help}</span>
          {extra}
          <div className="row">
            <button className="primary" disabled={act.busy} onClick={generate}>
              {act.busy ? "AI が考えています…" : REGEN[props.kind].button}
            </button>
            <button type="button" className="ghost" onClick={() => setRegen(false)}>
              やめる
            </button>
          </div>
        </div>
      )}
      <Err error={act.error} />
      {props.guide && shown.some((v) => !v.stale && v.status === "proposed") && (
        <details className="guide">
          <summary>使い方</summary>
          {props.guide}
        </details>
      )}
      {asList && (shown.length > 1 || hidden > 0) && (
        <div className="card version-list">
          <div className="toolbar" style={{ marginTop: 0 }}>
            <strong>版の一覧</strong>
            <span className="muted">選んだ版を下に表示します</span>
            <span className="spacer" />
            {(hidden > 0 || showOld) && (
              <button type="button" className="link" onClick={() => setShowOld(!showOld)}>
                {showOld ? "古い・却下した版を隠す" : `古い・却下した版も表示（${hidden}）`}
              </button>
            )}
          </div>
          <table>
            <tbody>
              {shown.map((v) => (
                <tr key={v.id} className={v.id === selected?.id ? "sel" : ""} onClick={() => setPicked(v.id)}>
                  <td className="vno">v{all.length - all.indexOf(v)}</td>
                  <td className="muted nowrap">{new Date(v.created_at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
                  <td className="vwhat">
                    {v.revision ? <>部分修正「{v.revision.instruction}」</> : v.generation_id ? "AI が書いた本文" : v.moved ? "並べ替え" : "直接編集"}
                  </td>
                  <td className="muted nowrap">{[...(v.content.markdown ?? "")].length.toLocaleString()} 字</td>
                  <td className="nowrap">
                    {v.approved ? (
                      <span className="badge ok">採用中</span>
                    ) : v.status === "rejected" ? (
                      <span className="badge bad">却下</span>
                    ) : v.stale ? (
                      <span className="badge warn">古い</span>
                    ) : past(v) ? (
                      <span className="muted">以前の版</span>
                    ) : (
                      <span className="badge warn">確認待ち</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {shown.filter((v) => !asList || v.id === selected?.id).map((v) => (
        <div key={v.id} className={`card ${v.approved ? "approved" : ""} ${v.status === "rejected" ? "rejected" : ""}`}>
          <div className="row card-head">
            <span className="muted">
              {new Date(v.created_at).toLocaleString("ja-JP")}
              {v.revision ? "・部分修正" : v.generation_id ? "・生成" : "・編集"}
            </span>
            {v.approved && <span className="badge ok">採用中（承認済み）</span>}
            {v.status === "rejected" && <span className="badge bad">却下</span>}
            {v.stale && <span className="badge warn">古い</span>}
            <span className="spacer" />
            {isOpen(v) && editing !== v.id && (
              <>
                {!v.approved && !v.stale && v.status === "proposed" && (
                  <button className="primary" disabled={act.busy} onClick={() => call(`${base}/versions/${v.id}/approve`)} title="承認すると次の段階に進めます">
                    {APPROVE[props.kind]}
                  </button>
                )}
                {props.kind !== "body" && (
                  <button disabled={act.busy} onClick={() => setEditing(v.id)}>
                    編集
                  </button>
                )}
                {!v.approved && v.status === "proposed" && (
                  <button disabled={act.busy} onClick={() => call(`${base}/versions/${v.id}/reject`)} title="この案を使わない">
                    却下
                  </button>
                )}
              </>
            )}
            {asList && <span className="badge">v{all.length - all.indexOf(v)}</span>}
            {!asList && !autoOpen(v) && editing !== v.id && (
              <button type="button" className="link" onClick={() => toggle(v.id)}>
                {opened.has(v.id) ? "たたむ" : "開く"}
              </button>
            )}
          </div>
          {!isOpen(v) ? (
            <div className="muted summary">{summary(v)}</div>
          ) : editing === v.id ? (
            <props.Editor
              initial={v.content}
              busy={act.busy}
              onCancel={() => setEditing(null)}
              onSave={async (content) => {
                if (await call(`${base}/versions/${v.id}/edit`, { content })) setEditing(null);
              }}
            />
          ) : (
            <>
              {props.render(v.content, v.id)}
              {v.stale && <p className="muted">古い理由：{STALE[v.stale]}</p>}
              {props.kind === "body" && (
                <p className="muted">
                  本文全体を Markdown のまま書き換えるときは{" "}
                  <button type="button" className="link-inline" disabled={act.busy} onClick={() => setEditing(v.id)}>
                    全文を編集
                  </button>
                </p>
              )}
            </>
          )}
        </div>
      ))}
      {!asList && (hidden > 0 || showOld) && (
        <button onClick={() => setShowOld(!showOld)}>{showOld ? "古い・却下したものを隠す" : `古い・却下したものも表示（${hidden} 件）`}</button>
      )}
    </>
  );
}

// -- editors ------------------------------------------------------------------------------

function PlanEditor({ initial, onSave, onCancel, busy }: { initial: Plan; onSave: (c: Plan) => void; onCancel: () => void; busy: boolean }) {
  const [p, setP] = useState<Plan>(initial);
  const field = (k: keyof Plan, label: string, rows = 1) => (
    <>
      <label>{label}</label>
      {rows > 1 ? <textarea rows={rows} value={p[k]} onChange={(e) => setP({ ...p, [k]: e.target.value })} /> : <input value={p[k]} onChange={(e) => setP({ ...p, [k]: e.target.value })} />}
    </>
  );
  return (
    <>
      {field("title", "タイトル")}
      {field("angle", "切り口", 2)}
      {field("claim", "主張", 2)}
      <Save busy={busy} onSave={() => onSave(p)} onCancel={onCancel} />
    </>
  );
}

function RefNames({ refs }: { refs?: [string, string[]][] }) {
  const { title } = useContext(Articles);
  if (!refs?.length) return null;
  return (
    <div className="muted">
      参考：
      {refs.map(([aid, a]) => `${title(aid)}${a.length ? `（${a.map((x) => ASPECTS[x]).join("・")}）` : ""}`).join("、")}
    </div>
  );
}

function OutlineView({ sections }: { sections: Section[] }) {
  const total = sections.reduce((n, s) => n + s.length, 0);
  return (
    <>
      {sections.map((s, i) => (
        <div key={i} style={{ marginBottom: 6 }}>
          <strong>{s.heading ? `## ${s.heading}` : "（見出しなしの導入）"}</strong> <span className="muted">{s.role} ・ {s.length} 字</span>
          <RefNames refs={s.refs} />
          <ul style={{ margin: 0 }}>
            {s.points.map((p, j) => (
              <li key={j}>{p}</li>
            ))}
          </ul>
        </div>
      ))}
      <p className="muted">合計 {total} 字</p>
    </>
  );
}

function OutlineEditor({ initial, onSave, onCancel, busy }: { initial: { sections: Section[] }; onSave: (c: { sections: Section[] }) => void; onCancel: () => void; busy: boolean }) {
  const [secs, setSecs] = useState<(Section & { pointsText?: string })[]>(initial.sections.map((s) => ({ ...s, pointsText: s.points.join("\n") })));
  const set = (i: number, patch: Partial<Section & { pointsText: string }>) => setSecs(secs.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= secs.length) return;
    const next = [...secs];
    [next[i], next[j]] = [next[j], next[i]];
    setSecs(next);
  };
  return (
    <>
      {secs.map((s, i) => (
        <div key={i} className="card">
          <div className="row">
            <strong>{i + 1}.</strong>
            <button type="button" onClick={() => move(i, -1)} disabled={i === 0}>
              ↑
            </button>
            <button type="button" onClick={() => move(i, 1)} disabled={i === secs.length - 1}>
              ↓
            </button>
            <button type="button" onClick={() => setSecs(secs.filter((_, j) => j !== i))} disabled={secs.length === 1}>
              削除
            </button>
          </div>
          <div className="grid">
            <div>
              <label>見出し案（本文では、書き手の書き方に合わせて変わることがあります。空なら見出しなし）</label>
              <input value={s.heading} onChange={(e) => set(i, { heading: e.target.value })} />
            </div>
            <div>
              <label>役割</label>
              <input value={s.role} onChange={(e) => set(i, { role: e.target.value })} />
            </div>
          </div>
          <label>要点（1 行に 1 つ）</label>
          <textarea rows={3} value={s.pointsText} onChange={(e) => set(i, { pointsText: e.target.value })} />
          <label>目安の文字数</label>
          <input type="number" min={0} step={50} value={s.length} onChange={(e) => set(i, { length: Number(e.target.value) })} />
          <SectionRefs refs={s.refs ?? []} onChange={(refs) => set(i, { refs })} total={new Set(secs.flatMap((x) => (x.refs ?? []).map(([aid]) => aid))).size} />
        </div>
      ))}
      <button type="button" onClick={() => setSecs([...secs, { heading: "", role: "", points: [], length: 200, pointsText: "" }])}>
        章を追加
      </button>
      <Save
        busy={busy}
        onCancel={onCancel}
        onSave={() =>
          onSave({
            sections: secs.map(({ pointsText, ...s }) => ({ ...s, points: (pointsText ?? "").split("\n").map((p) => p.trim()).filter(Boolean) })),
          })
        }
      />
    </>
  );
}

function BodyEditor({ initial, onSave, onCancel, busy }: { initial: { markdown: string }; onSave: (c: { markdown: string }) => void; onCancel: () => void; busy: boolean }) {
  const [md, setMd] = useState(initial.markdown);
  return (
    <>
      <textarea rows={24} value={md} onChange={(e) => setMd(e.target.value)} />
      <Save busy={busy} onSave={() => onSave({ markdown: md })} onCancel={onCancel} />
    </>
  );
}

function Save({ busy, onSave, onCancel }: { busy: boolean; onSave: () => void; onCancel: () => void }) {
  return (
    <div className="row" style={{ marginTop: 8 }}>
      <button className="primary" disabled={busy} onClick={onSave}>
        新しい版として保存
      </button>
      <button onClick={onCancel}>やめる</button>
    </div>
  );
}

/** The articles one section should follow, and in what (章単位の参考記事). */
function SectionRefs({ refs, onChange, total }: { refs: [string, string[]][]; onChange: (r: [string, string[]][]) => void; total: number }) {
  const { choices, title } = useContext(Articles);
  const open = choices.filter((c) => !refs.some(([aid]) => aid === c.id));
  const full = refs.length >= MAX_SECTION_REFS || total >= MAX_OUTLINE_REFS;
  const toggle = (k: number, a: string) =>
    onChange(refs.map(([aid, as], j) => (j === k ? [aid, as.includes(a) ? as.filter((x) => x !== a) : [...as, a]] : [aid, as])));
  return (
    <>
      <label>この章で手本にする記事（任意。1 章 {MAX_SECTION_REFS} 本、全体で {MAX_OUTLINE_REFS} 本まで）</label>
      {refs.map(([aid, as], k) => (
        <div className="row" key={aid}>
          {title(aid)}
          {Object.entries(ASPECTS).map(([a, label]) => (
            <label key={a} className="row" style={{ margin: 0 }}>
              <input type="checkbox" checked={as.includes(a)} onChange={() => toggle(k, a)} />
              {label}
            </label>
          ))}
          <button type="button" onClick={() => onChange(refs.filter((_, j) => j !== k))}>
            外す
          </button>
        </div>
      ))}
      {!full && open.length > 0 && (
        <select value="" onChange={(e) => e.target.value && onChange([...refs, [e.target.value, []]])} style={{ width: "auto" }}>
          <option value="">記事を足す…</option>
          {open.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      )}
      {!full && !open.length && <p className="muted">候補は過去記事調査の記事と、学習ライブラリで「参考にする」を押した記事です。</p>}
    </>
  );
}

interface Fact {
  text: string;
  at: number;
  kind: string;
  source: "brief" | "past" | "unknown";
  articles: { id: string; title: string; published_at: string | null }[];
}
const FACT_KIND: Record<string, string> = {
  number: "数・回数",
  place: "地名",
  institution: "施設",
  person: "人",
  speech: "人の言葉",
  name: "名前",
  detail: "部位・左右",
};

/** The facts in a body and where each is backed (依頼・過去記事・要確認). */
interface LinkCheck {
  url: string;
  label: string | null;
  source: "past" | "external" | "suspect";
  article: { id: string; title: string } | null;
  at: number;
}

function Facts({ draftId, vid, onFix }: { draftId: string; vid: string; onFix?: (at: number, instruction: string) => void }) {
  const r = useApi<{ facts: Fact[]; links?: LinkCheck[] }>(`/drafts/${draftId}/versions/${vid}/facts`);
  if (r.error) return <Err error={r.error} />;
  if (!r.data) return <p className="muted">事実を確かめています…</p>;
  const by = (s: Fact["source"]) => r.data!.facts.filter((f) => f.source === s);
  // names (カタカナ語・英単語) are mostly ordinary words: shown apart, not counted as 要確認
  const unknown = by("unknown").filter((f) => f.kind !== "name");
  const names = by("unknown").filter((f) => f.kind === "name");
  const past = by("past");
  const links = r.data.links ?? [];
  const suspect = links.filter((l) => l.source === "suspect");
  return (
    <div className="facts">
      <strong>事実の確認</strong>
      <span className="muted">（本文の具体的な言葉が、依頼か過去記事にあるか。言葉で探すので、見落としも誤りもあります）</span>
      {unknown.length ? (
        <div>
          <span className="badge warn">要確認 {unknown.length}</span> 依頼にも過去記事にもない：
          <ul>
            {unknown.map((f) => (
              <li key={f.text}>
                {f.text} <span className="muted">（{FACT_KIND[f.kind] ?? f.kind}）</span>{" "}
                {onFix && (
                  <button type="button" onClick={() => onFix(f.at, `「${f.text}」は依頼にも過去記事にもないので、使わずに、ぼかして書き直す`)}>
                    直す
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="muted">依頼にも過去記事にもない言葉は見つかりませんでした。</div>
      )}
      {names.length > 0 && (
        <details>
          <summary>依頼にも過去記事にもない名前 {names.length}（ふつうの言葉が多い。製品名・サービス名なら確かめる）</summary>
          <div>{names.map((f) => f.text).join("、")}</div>
        </details>
      )}
      {past.length > 0 && (
        <details>
          <summary>過去記事にある {past.length}</summary>
          <ul>
            {past.map((f) => (
              <li key={f.text}>
                {f.text} <span className="muted">← {f.articles.map((a) => a.title).join("、")}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="muted">依頼にある {by("brief").length}</div>
      {links.length > 0 && (
        <div className="links-check">
          <strong>リンク</strong>{" "}
          {suspect.length ? <span className="badge warn">要確認 {suspect.length}</span> : <span className="badge ok">問題なし</span>}{" "}
          <span className="muted">過去記事 {links.filter((l) => l.source === "past").length} ・ 外部サイト {links.filter((l) => l.source === "external").length}</span>
          {suspect.length > 0 && (
            <ul>
              {suspect.map((l) => (
                <li key={l.at}>
                  {l.label ? `「${l.label}」→ ` : ""}
                  <code>{l.url}</code> <span className="muted">（過去記事にない URL。作り話の可能性があります）</span>{" "}
                  {onFix && (
                    <button type="button" onClick={() => onFix(l.at, `リンク ${l.url} は過去記事にない URL なので、<links> にある正しい過去記事の URL に直すか、リンクを外す`)}>
                      直す
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

interface Issue {
  block: number;
  kind: string;
  problem: string;
  suggestion: string;
  locked: boolean;
}
const ISSUE_KIND: Record<string, string> = { contradiction: "食い違い", duplicate: "重複", gap: "つながり" };

const blockRange = (start: number, end: number) => (end - start === 1 ? `第 ${start + 1} 段落` : `第 ${start + 1}〜${end} 段落`);

/** A body: its text by blocks, the fact check, and partial revision (Phase 6). */
function BodyView(props: {
  draftId: string;
  vid: string;
  markdown: string;
  revision: Revision | null;
  moved: boolean;
  locked: number[];
  blockIds: string[];
  parent: string | null;
  parentId: string | null;
  approved: boolean;
  onView: (v: View) => void;
}) {
  const undoAct = useAction();
  // re-instruct: the same range of the version it came from, with another instruction
  const [redo, setRedo] = useState<string | null>(null);
  const redoAct = useAction();
  const isLocked = (i: number) => props.locked.includes(i);
  const lockAct = useAction();
  const toggleLock = (i: number) =>
    lockAct.run(async () => {
      props.onView(await api(`/drafts/${props.draftId}/versions/${props.vid}/lock`, { body: { block: i, locked: !isLocked(i) } }));
      if (sel && i >= sel[0] && i < sel[1]) setSel(null);
    });
  const blocks = splitBlocks(props.markdown);
  const [sel, setSel] = useState<[number, number] | null>(null);
  const [instruction, setInstruction] = useState("");
  const [compare, setCompare] = useState(false);
  const [show, setShow] = useState<"preview" | Format>("preview");
  const [settings] = useSettings();
  const raw = show === "markdown";
  const checkAct = useAction();
  const [issues, setIssues] = useState<Issue[] | null>(null);
  // direct editing of one block: saving makes a new version (an edit) from this one
  const [editing, setEditing] = useState<{ i: number; text: string } | null>(null);
  const editAct = useAction();
  const saveBlock = () =>
    editAct.run(async () => {
      const md = joinBlocks(spliceBlocks(blocks, editing!.i, editing!.i + 1, editing!.text));
      const r = await api(`/drafts/${props.draftId}/versions/${props.vid}/edit`, { body: { content: { markdown: md } } });
      props.onView(r.draft);
      setEditing(null);
    });
  // ↑ ↓: a new version with the block (a heading: its chapter) moved; the blocks keep their IDs
  const moveAct = useAction();
  const move = (i: number, dir: -1 | 1) => {
    const t = moveTarget(blocks, i, dir);
    if (!t) return;
    moveAct.run(async () => {
      const r = await api(`/drafts/${props.draftId}/versions/${props.vid}/move`, { body: { start: t[0], end: t[1], to: t[2] } });
      setSel(null);
      props.onView(r.draft);
    });
  };
  const act = useAction();
  const wholeAct = useAction();
  const [wholeOpen, setWholeOpen] = useState(false);
  const pick = (i: number) => {
    if (isLocked(i) || editing) return;
    if (!sel) return setSel([i, i + 1]);
    if (i >= sel[0] && i < sel[1]) return setSel(sel[1] - sel[0] === 1 ? null : [i, i + 1]);
    const next: [number, number] = [Math.min(sel[0], i), Math.max(sel[1], i + 1)];
    if (props.locked.some((l) => l >= next[0] && l < next[1])) return setSel([i, i + 1]);
    setSel(next);
  };
  // a chapter: a heading and the blocks up to the next heading of the same or a higher level
  const level = headingLevel;
  const chapter = (i: number) => chapterRange(blocks, i);
  const chapterLocked = (i: number) => {
    const [a, b] = chapter(i);
    return props.locked.some((l) => l >= a && l < b);
  };
  const rev = props.revision;
  const newEnd = rev && props.parent ? rev.end + blocks.length - splitBlocks(props.parent).length : 0;
  return (
    <>
      {(rev || props.parent) && (
        <div className="rev-head">
          <div className="rev-what">
            {rev ? (
              <>
                <span className="badge">{rev.end - rev.start === splitBlocks(props.parent ?? "").length ? "全体" : blockRange(rev.start, rev.end)}</span>
                <span>「{rev.instruction}」で直した版</span>
              </>
            ) : (
              <span className="muted">{props.moved ? "前の版の段落を並べ替えた版" : "前の版を直接編集した版"}</span>
            )}
          </div>
          <div className="row">
            {props.parent && (
              <button type="button" className={compare ? "on-toggle" : ""} onClick={() => setCompare(!compare)}>
                {compare ? "違いを閉じる" : "前の版との違いを見る"}
              </button>
            )}
            {rev && (
              <button type="button" onClick={() => setRedo(redo === null ? rev.instruction : null)}>
                {redo === null ? "指示を変えてやり直す" : "やり直すのをやめる"}
              </button>
            )}
            {rev && (
              <button
                type="button"
                disabled={checkAct.busy}
                onClick={() => checkAct.run(async () => setIssues((await api(`/drafts/${props.draftId}/versions/${props.vid}/consistency`, { body: {} })).issues))}
              >
                {checkAct.busy ? "確かめています…" : "ほかの部分との食い違いを確かめる"}
              </button>
            )}
            {props.approved && props.parentId && (
              <button
                type="button"
                className="ghost"
                disabled={undoAct.busy}
                onClick={() => undoAct.run(async () => props.onView(await api(`/drafts/${props.draftId}/versions/${props.vid}/undo`, { body: {} })))}
                title="この版を却下して、元にした版を採用に戻します"
              >
                {undoAct.busy ? "戻しています…" : "↶ この変更を取り消す"}
              </button>
            )}
          </div>
        </div>
      )}
      {rev && redo !== null && (
        <div className="revise">
          <strong>修正前の版の{blockRange(rev.start, rev.end)}を、別の指示で直す</strong>
          <span className="muted">（この版はそのまま残ります。新しい版が増えるので、よいほうを承認してください）</span>
          <textarea rows={2} value={redo} onChange={(e) => setRedo(e.target.value)} />
          <Err error={redoAct.error} />
          <div className="row">
            <button
              className="primary"
              disabled={redoAct.busy || !redo.trim() || redo.trim() === rev.instruction.trim()}
              onClick={() =>
                redoAct.run(async () => {
                  const r = await api(`/drafts/${props.draftId}/versions/${rev.from}/revise`, { body: { start: rev.start, end: rev.end, instruction: redo } });
                  props.onView(r.draft);
                  setRedo(null);
                })
              }
            >
              {redoAct.busy ? "直しています…" : "この指示で直す"}
            </button>
          </div>
        </div>
      )}
      <Err error={undoAct.error} />
      <Err error={checkAct.error} />
      {issues && (
        <div className="issues">
          {issues.length === 0 ? (
            <span className="muted">ほかの部分との食い違い・重複は見つかりませんでした。</span>
          ) : (
            <>
              <strong>ほかの部分への提案</strong>
              <span className="muted">（自動では直しません。直すなら「この提案で直す」から部分修正にします）</span>
              <ul>
                {issues.map((x, k) => (
                  <li key={k}>
                    {blockRange(x.block, x.block + 1)}（{ISSUE_KIND[x.kind] ?? x.kind}）：{x.problem}
                    <br />
                    <span className="muted">提案：{x.suggestion}</span>{" "}
                    {x.locked ? (
                      <span className="muted">（ロック中）</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setSel([x.block, x.block + 1]);
                          setInstruction(x.suggestion);
                        }}
                      >
                        この提案で直す
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {compare && props.parent && <Diff before={props.parent} after={props.markdown} />}
      <div className="toolbar">
        <button type="button" onClick={() => setWholeOpen(!wholeOpen)} title="書いてある内容と話の順番はそのままで、文体や形式（箇条書き・です・ます調など）だけを変えます">
          ✨ 全体の書き方を変える
        </button>
        <span className="spacer" />
        <span className="view-toggle">
          {(["preview", "markdown", "hatena"] as const).map((k) => (
            <button key={k} type="button" className={show === k ? "on" : ""} onClick={() => setShow(k)}>
              {k === "preview" ? "プレビュー" : FORMATS[k]}
            </button>
          ))}
        </span>
      </div>
      {wholeOpen && (
      <WholeRewrite
        onClose={() => setWholeOpen(false)}
        locked={props.locked.length > 0}
        onRewrite={(text) =>
          wholeAct.run(async () => {
            const r = await api(`/drafts/${props.draftId}/versions/${props.vid}/revise`, { body: { start: 0, end: blocks.length, instruction: text } });
            props.onView(r.draft);
            return true;
          })
        }
        busy={wholeAct.busy}
        error={wholeAct.error}
      />
      )}
      {show === "hatena" ? (
        <>
          <p className="muted">はてなブログの「はてな記法モード」に貼る形です。段落を選んで直すときは、プレビューか Markdown に戻してください。</p>
          <pre className="article">{toHatena(props.markdown, settings?.hatena)}</pre>
        </>
      ) : (
      <div className={`article blocks ${raw ? "" : "preview"}`}>
        {blocks.map((b, i) => (
          <div
            key={props.blockIds[i] ?? i}
            className={`block ${sel && i >= sel[0] && i < sel[1] ? "selected" : ""} ${rev && i >= rev.start && i < newEnd ? "changed" : ""} ${isLocked(i) ? "locked" : ""}`}
            onClick={() => pick(i)}
            title={isLocked(i) ? "ロック中：AI の修正では変わりません" : "クリックで選ぶ（続けて押すと範囲を広げる）"}
          >
            <button
              type="button"
              className="lock"
              disabled={lockAct.busy}
              onClick={(e) => {
                e.stopPropagation();
                toggleLock(i);
              }}
              title={isLocked(i) ? "ロックを外す" : "ロックする（AI の修正で変えない）"}
            >
              {isLocked(i) ? "🔒" : "🔓"}
            </button>
            <button
              type="button"
              className="pen"
              onClick={(e) => {
                e.stopPropagation();
                setSel(null);
                setEditing({ i, text: b });
              }}
              title={isLocked(i) ? "この段落を直接書き換える（ロックは外れます）" : "この段落を直接書き換える"}
            >
              ✎
            </button>
            {!editing && (
              <span className="move" onClick={(e) => e.stopPropagation()}>
                <button type="button" disabled={moveAct.busy || !moveTarget(blocks, i, -1)} onClick={() => move(i, -1)} title={level(b) ? "この章をひとつ上へ（新しい版）" : "この段落をひとつ上へ（新しい版）"}>
                  ↑
                </button>
                <button type="button" disabled={moveAct.busy || !moveTarget(blocks, i, 1)} onClick={() => move(i, 1)} title={level(b) ? "この章をひとつ下へ（新しい版）" : "この段落をひとつ下へ（新しい版）"}>
                  ↓
                </button>
              </span>
            )}
            {level(b) > 0 && !editing && (
              <button
                type="button"
                className="chapter"
                disabled={chapterLocked(i)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSel(chapter(i));
                }}
                title={chapterLocked(i) ? "この章にはロックした段落があります" : "この章をまとめて選ぶ"}
              >
                章
              </button>
            )}
            {editing?.i === i ? (
              <div className="block-edit" onClick={(e) => e.stopPropagation()}>
                <textarea
                  rows={Math.max(3, editing.text.split("\n").length + 1)}
                  value={editing.text}
                  autoFocus
                  onChange={(e) => setEditing({ i, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditing(null);
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && editing.text.trim()) saveBlock();
                  }}
                />
                <Err error={editAct.error} />
                <div className="row">
                  <button className="primary" disabled={editAct.busy || !editing.text.trim() || editing.text === b} onClick={saveBlock}>
                    {editAct.busy ? "保存しています…" : "保存（新しい版）"}
                  </button>
                  <button type="button" onClick={() => setEditing(null)}>
                    やめる
                  </button>
                  <span className="muted">⌘+Enter で保存、Esc でやめる。空行を入れると段落が分かれます。</span>
                </div>
              </div>
            ) : raw ? (
              b
            ) : (
              <MarkdownBlock text={b} />
            )}
          </div>
        ))}
      </div>
      )}
      {sel && (
        <div className="revise floating">
          <strong>{blockRange(sel[0], sel[1])}を直す</strong>
          <span className="muted">（ほかの部分は変わりません。直した結果は新しい版になります）</span>
          <textarea rows={2} value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="例：半分に短くする／もっとくだけた感じに／この段落の事実をぼかす" />
          <Err error={act.error} />
          <div className="row">
            <button
              className="primary"
              disabled={act.busy || !instruction.trim()}
              onClick={() =>
                act.run(async () => {
                  const r = await api(`/drafts/${props.draftId}/versions/${props.vid}/revise`, { body: { start: sel[0], end: sel[1], instruction } });
                  props.onView(r.draft);
                  setSel(null);
                  setInstruction("");
                })
              }
            >
              {act.busy ? "直しています…" : "この部分を直す"}
            </button>
            <button type="button" onClick={() => setSel(null)}>
              選ぶのをやめる
            </button>
          </div>
        </div>
      )}
      <Err error={lockAct.error} />
      <Err error={moveAct.error} />
      <Facts
        draftId={props.draftId}
        vid={props.vid}
        onFix={(at, text) => {
          const i = blockAt(props.markdown, at);
          if (isLocked(i)) return;
          setSel([i, i + 1]);
          setInstruction(text);
        }}
      />
    </>
  );
}

/** はてなブログへ下書きとして送る (ADR 0023). Two steps, so one click never sends; never publishes. */
function HatenaPost({ view, onView, format }: { view: View; onView: (v: View) => void; format: Format }) {
  const act = useAction();
  const [asking, setAsking] = useState(false);
  const sent = view.hatena?.sent ?? null;
  const send = () =>
    act.run(async () => {
      const r = await api<{ draft: View }>(`/drafts/${view.id}/hatena`, { body: {} });
      setAsking(false);
      onView(r.draft);
    });
  return (
    <div className="hatena-post">
      <h3>はてなブログに下書きとして送る</h3>
      <p className="muted">
        公開はしません。はてなブログの下書きに入るので、見た目を確かめてから、はてなブログで公開してください。{FORMATS[format]}で送ります。ブログの編集モードと違うときは、設定で形式を合わせます。
      </p>
      {sent && (
        <p>
          <span className="badge ok">送り済み</span> {new Date(sent.at).toLocaleString()}
          {sent.preview && (
            <>
              {" "}
              <a href={sent.preview} target="_blank" rel="noreferrer">
                プレビュー
              </a>
            </>
          )}
          {sent.url && (
            <>
              {" "}
              <a className="muted" href={sent.url} target="_blank" rel="noreferrer">
                公開したときの URL
              </a>
            </>
          )}
        </p>
      )}
      <Err error={act.error} />
      {asking ? (
        <div className="row">
          <button className="primary" disabled={act.busy} onClick={send}>
            {sent ? "送った下書きを、この本文で上書きする" : "下書きとして送る"}
          </button>
          <button disabled={act.busy} onClick={() => setAsking(false)}>
            やめる
          </button>
        </div>
      ) : (
        <button onClick={() => setAsking(true)}>{sent ? "もう一度送る…" : "はてなブログに送る…"}</button>
      )}
    </div>
  );
}

/** 完成: finish with the approved body; copy or download it, and the draft's feedback. */
function Finish({ view, onView }: { view: View; onView: (v: View) => void }) {
  const act = useAction();
  const [copied, setCopied] = useState(false);
  const body = view.versions.find((v) => v.id === view.approved.body);
  const markdown: string = body?.content.markdown ?? "";
  const [settings] = useSettings();
  const [chosen, setFormat] = useState<Format | null>(null);
  const format = chosen ?? settings?.format ?? "markdown";
  const text = format === "hatena" ? toHatena(markdown, settings?.hatena) : markdown;
  const label = FORMATS[format];
  const save = (name: string, text: string, type: string) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const done = view.stage === "done";
  const copy = () =>
    act.run(async () => {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  return (
    <>
      <section className={`card finish ${done ? "approved" : ""}`}>
        <h2 style={{ marginTop: 0 }}>1. タイトル</h2>
        <TitleEditor view={view} onView={onView} />
        <h2>2. 完成にする</h2>
        <p className="muted">
          {done
            ? `${new Date(view.completed!.at!).toLocaleString()} に完成にしました。あとから本文を直したら、もう一度ここで完成にします。`
            : "決めた本文で記事を完成にします。直した前後や指示が、あなたの好みの学習に使われます。完成にしたあとも直せます。"}
        </p>
        <Err error={act.error} />
        {done ? (
          <>
            <span className="badge ok">完成済み</span>
            <RatingEditor view={view} onView={onView} />
          </>
        ) : (
          <button className="primary big" disabled={act.busy} onClick={() => act.run(async () => onView(await api(`/drafts/${view.id}/complete`, { body: {} })))}>
            ✓ 完成にする
          </button>
        )}
        <DifficultyEditor view={view} onView={onView} />
        <h2>3. ブログに貼る</h2>
        <div className="row">
          <FormatToggle format={format} onChange={setFormat} />
          <button className={done ? "primary" : ""} onClick={copy}>
            {copied ? "✓ コピーしました" : `${label}でコピー`}
          </button>
          <button onClick={() => save(`${(view.title ?? view.brief.theme).slice(0, 40) || "article"}.${format === "hatena" ? "txt" : "md"}`, text, format === "hatena" ? "text/plain" : "text/markdown")}>
            ダウンロード
          </button>
          <a className="muted" href="#/settings">
            形式の既定と記法の細かい書き方は設定で
          </a>
        </div>
        {done && view.hatena?.configured && <HatenaPost view={view} onView={onView} format={settings?.format ?? "markdown"} />}
      </section>
      <ArticleReader title={view.title ?? view.brief.theme} markdown={markdown} hatena={settings?.hatena} label={done ? "完成した本文" : "決めた本文"} />
      <details className="optional">
        <summary>
          そのほかの操作 <span className="tag-optional">任意</span>
          <span className="muted">学習に使うか・完成の取り消し・フィードバックの書き出し</span>
        </summary>
        <label className="option">
          <input
            type="checkbox"
            checked={!view.learning_excluded}
            disabled={act.busy}
            onChange={(e) => act.run(async () => onView(await api(`/drafts/${view.id}/learning`, { method: "PUT", body: { include: e.target.checked } })))}
          />
          この記事の校正を学習に使う
        </label>
        <div className="row">
          {done && (
            <button disabled={act.busy} onClick={() => act.run(async () => onView(await api(`/drafts/${view.id}/uncomplete`, { body: {} })))}>
              完成を取り消す
            </button>
          )}
          <button onClick={() => act.run(async () => save(`${view.id}-feedback.json`, JSON.stringify(await api(`/drafts/${view.id}/feedback`), null, 2), "application/json"))}>
            フィードバックを書き出す（JSON）
          </button>
        </div>
      </details>
    </>
  );
}

const RATING_LABELS = ["", "自分らしくない", "あまり自分らしくない", "半々", "だいたい自分らしい", "自分が書いたよう"];

/**
 * 本人らしさ: how much the finished article reads like the author, 1–5. Counted per artifact on
 * the evaluation screen, so how well each learning result writes shows up in real articles.
 */
function RatingEditor({ view, onView }: { view: View; onView: (v: View) => void }) {
  const act = useAction();
  const r = view.rating;
  const [note, setNote] = useState(r?.note ?? "");
  useEffect(() => setNote(view.rating?.note ?? ""), [view.rating?.note]);
  const put = (score: number | null, n = note) => act.run(async () => onView(await api(`/drafts/${view.id}/rating`, { method: "PUT", body: { score, note: n } })));
  return (
    <div className="rating">
      <h3>本人らしさ</h3>
      <p className="muted">
        仕上がった記事は、どれくらい自分が書いたように読めますか。学習成果物ごとに集計して、評価画面に出します。
      </p>
      <div className="rating-scale" role="radiogroup" aria-label="本人らしさ">
        {[1, 2, 3, 4, 5].map((n) => (
          <button key={n} role="radio" aria-checked={r?.score === n} className={r?.score === n ? "picked" : ""} disabled={act.busy} onClick={() => put(n)}>
            <b>{n}</b>
            <span>{RATING_LABELS[n]}</span>
          </button>
        ))}
      </div>
      {r && (
        <div className="row">
          <input value={note} maxLength={500} placeholder="理由のメモ（任意）：例「語尾は自分らしいが、まとめが硬い」" onChange={(e) => setNote(e.target.value)} />
          <button disabled={act.busy || note === (r.note ?? "")} onClick={() => put(r.score)}>
            メモを保存
          </button>
          <button className="link" disabled={act.busy} onClick={() => put(null, "")}>
            評価を取り消す
          </button>
        </div>
      )}
      <Err error={act.error} />
    </div>
  );
}

/**
 * 題材の難しさ: how hard the subject was, as the author judges it. The proofreading burden is
 * broken down by it on the dashboard, so a hard subject does not read as a worse artifact.
 */
function DifficultyEditor({ view, onView }: { view: View; onView: (v: View) => void }) {
  const act = useAction();
  const put = (difficulty: number | null) => act.run(async () => onView(await api(`/drafts/${view.id}/difficulty`, { method: "PUT", body: { difficulty } })));
  return (
    <div className="rating">
      <h3>
        題材の難しさ <span className="tag-optional">任意</span>
      </h3>
      <p className="muted">仕上がりではなく、題材そのものについて。調べものや考えの整理が多いものは「難しい」です。校正の手間を難しさ別に比べるのに使います。</p>
      <div className="rating-scale" role="radiogroup" aria-label="題材の難しさ">
        {[1, 2, 3].map((n) => (
          <button key={n} role="radio" aria-checked={view.difficulty === n} className={view.difficulty === n ? "picked" : ""} disabled={act.busy} onClick={() => put(view.difficulty === n ? null : n)}>
            <b>{n}</b>
            <span>{DIFFICULTY_LABELS[n]}</span>
          </button>
        ))}
      </div>
      <Err error={act.error} />
    </div>
  );
}

/** The article's title: kept apart from the plan, picked from suggestions or written. */
function TitleEditor({ view, onView }: { view: View; onView: (v: View) => void }) {
  const act = useAction();
  const [editing, setEditing] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [cands, setCands] = useState<{ generation_id: string; titles: string[] } | null>(null);
  const set = (title: string | null, generation_id?: string) =>
    act.run(async () => {
      onView(await api(`/drafts/${view.id}/title`, { method: "PUT", body: { title, generation_id } }));
      setEditing(null);
      setCands(null);
    });
  return (
    <div className="title-editor">
      <div className="row">
        <strong>タイトル</strong>
        {editing === null ? (
          <>
            <span className="title-now">{view.title ?? "（なし）"}</span>
            <span className="muted">{view.title_set ? "（校正で決めたもの）" : "（企画のもの）"}</span>
            <button type="button" onClick={() => setEditing(view.title ?? "")}>
              書き直す
            </button>
            {view.title_set && (
              <button type="button" disabled={act.busy} onClick={() => set(null)}>
                企画のタイトルに戻す
              </button>
            )}
          </>
        ) : (
          <>
            <input className="grow" value={editing} onChange={(e) => setEditing(e.target.value)} />
            <button className="primary" disabled={act.busy || !editing.trim()} onClick={() => set(editing)}>
              保存
            </button>
            <button type="button" onClick={() => setEditing(null)}>
              やめる
            </button>
          </>
        )}
      </div>
      <div className="row">
        <button
          disabled={act.busy}
          onClick={() => act.run(async () => setCands(await api(`/drafts/${view.id}/title/suggest`, { body: { instruction } })))}
        >
          {act.busy ? "考えています…" : "✨ AI にタイトル案を出してもらう"}
        </button>
      </div>
      <details className="optional" open={!!instruction}>
        <summary>
          AI への追加指示 <span className="tag-optional">任意</span>
        </summary>
        <input value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="例：短く／問いかけにする" />
      </details>
      {cands && (
        <ul className="title-cands">
          {cands.titles.map((t) => (
            <li key={t}>
              {t}{" "}
              <button type="button" disabled={act.busy} onClick={() => set(t, cands.generation_id)}>
                これにする
              </button>
            </li>
          ))}
        </ul>
      )}
      <Err error={act.error} />
    </div>
  );
}

// -- the format a body is copied in: the default comes from 設定, a toggle changes it here -----

function FormatToggle({ format, onChange }: { format: Format; onChange: (f: Format) => void }) {
  return (
    <span className="row view-toggle">
      {(Object.keys(FORMATS) as Format[]).map((k) => (
        <button key={k} type="button" className={format === k ? "on" : ""} onClick={() => onChange(k)}>
          {FORMATS[k]}
        </button>
      ))}
    </span>
  );
}

/** The memo, on the plan page: changing it changes the brief, so what was made before goes stale. */
function MemoPanel({ view, onView, onSaved }: { view: View; onView: (v: View) => void; onSaved: () => void }) {
  const saved = view.brief.memo ?? "";
  const [memo, setMemo] = useState(saved);
  const [open, setOpen] = useState(!!saved);
  const act = useAction();
  const made = view.versions.some((v) => !v.stale);
  return (
    <details className="optional" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        下書き・メモ <span className="tag-optional">任意</span>
        <span className="muted">{saved ? `${[...saved].length.toLocaleString()} 字のメモがあります` : "途中までの下書きや、書きたいことのメモを渡すと、企画・構成・本文がそれに沿います"}</span>
      </summary>
      <MemoField value={memo} onChange={setMemo} rows={8} bare />
      <Err error={act.error} />
      <div className="row">
        <button
          disabled={act.busy || memo.trim() === saved.trim()}
          onClick={() =>
            act.run(async () => {
              onView(await api(`/drafts/${view.id}/brief`, { method: "PUT", body: { ...view.brief, memo, options: view.options } }));
              onSaved();
            })
          }
        >
          {act.busy ? "保存しています…" : "メモを保存"}
        </button>
        {memo.trim() !== saved.trim() && (
          <button type="button" className="ghost" onClick={() => setMemo(saved)}>
            元に戻す
          </button>
        )}
        <span className="muted">{made ? "保存すると依頼が変わり、今までの企画・構成・本文は「古い」になります（消えません）。" : "保存してから企画案を出すと、メモに沿った企画になります。"}</span>
      </div>
    </details>
  );
}

/** Rewrite the whole body by one instruction, keeping its content: a revision of every block. */
function WholeRewrite(props: { locked: boolean; busy: boolean; error: string | null; onClose: () => void; onRewrite: (instruction: string) => Promise<boolean | undefined> }) {
  const [text, setText] = useState("");
  const setOpen = (o: boolean) => !o && props.onClose();
  return (
    <div className="revise whole">
      <strong>全体の書き方を変える</strong>
      <span className="muted">（書いてある内容と話の順番はそのまま。直した結果は新しい版になり、この版も残ります）</span>
      {props.locked ? (
        <p className="muted">ロックした段落があるので、全体の書き方は変えられません。ロックを外すか、段落を選んで直してください。</p>
      ) : (
        <>
          <textarea rows={2} value={text} autoFocus onChange={(e) => setText(e.target.value)} placeholder="例：もっと箇条書きでメモっぽく／です・ます調に／全体を 2 割短く" />
          <Err error={props.error} />
          <div className="row">
            <button
              className="primary"
              disabled={props.busy || !text.trim()}
              onClick={async () => {
                if (await props.onRewrite(text)) {
                  setText("");
                  setOpen(false);
                }
              }}
            >
              {props.busy ? "書き方を変えています…" : "この書き方に変える"}
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              やめる
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** 次にやること: one clear next action for the page, at its top. */
/**
 * 一括生成: the rest of the plan, outline and body in one go, each approved as it comes (one plan
 * candidate). Offered while no proposals wait for the author, who then proofreads as usual.
 */
function RunAll({ view: d, onView }: { view: View; onView: (v: View) => void }) {
  const act = useAction();
  const stage = d.stage as string;
  if (stage !== "plan" && stage !== "outline" && stage !== "body") return null;
  if (d.versions.some((v) => v.kind === stage && v.status === "proposed" && !v.stale && !v.approved)) return null;
  const rest = (["plan", "outline", "body"] as const).slice(["plan", "outline", "body"].indexOf(stage)).map((k) => STAGE_LABELS[k]);
  return (
    <div className="row run-all">
      <button
        disabled={act.busy}
        onClick={() =>
          act.run(async () => {
            const r = await api<{ draft: View }>(`/drafts/${d.id}/run`, { body: {} });
            onView(r.draft);
            location.hash = `#/drafts/${d.id}/body`;
          })
        }
      >
        {act.busy ? `${rest.join("・")}を作っています…` : `${rest.join(" → ")}をまとめて作る`}
      </button>
      <span className="muted">確かめずに AI の案をそのまま決めて、本文の校正から始めます（企画は 1 案だけ）。あとから戻って作り直せます。</span>
      <Err error={act.error} />
    </div>
  );
}

function NextStep(props: { view: View; sec: string; href: (k: any) => string; current: (k: Kind) => boolean }) {
  const { view: d, sec, href } = props;
  const card = (text: string, sub: string | null, action?: { href: string; label: string }, done = false) => (
    <div className={`next-card ${done ? "done" : ""}`}>
      <div className="text">
        <span className="label">{done ? "完了" : "次にやること"}</span>
        <strong>{text}</strong>
        {sub && <span className="muted">{sub}</span>}
      </div>
      {action && (
        <a className="button primary big" href={action.href}>
          {action.label} →
        </a>
      )}
    </div>
  );
  const proposed = (k: Kind) => d.versions.some((v) => v.kind === k && v.status === "proposed" && !v.stale && !v.approved);
  if (sec === "brief") return props.current("plan") ? null : card("依頼の内容を確かめたら、企画を考えます", "依頼を変えたいときは、下の「依頼を変える」から。", { href: href("plan"), label: "企画へ" });
  const step = (k: Kind, name: string, nextSec: string, nextLabel: string, pick: string) => {
    if (props.current(k)) return card(`${name}が決まりました`, null, { href: href(nextSec), label: nextLabel }, true);
    if (proposed(k)) return card(pick, `直したいときは${k === "body" ? "段落を選んで直す" : "「編集」"}、どれも違えば「${REGEN[k].button}」。`);
    return null;
  };
  if (sec === "plan") return step("plan", "企画", "outline", "構成へ進む", "気に入った案の「この企画にする」を押してください");
  if (sec === "outline") return step("outline", "構成", "body", "本文へ進む", "構成を確かめて「この構成にする」を押してください");
  if (sec === "body") return step("body", "本文", "finish", "完成へ進む", "本文を読みながら直し、よければ「この本文にする」を押してください");
  if (sec === "finish")
    return d.stage === "done"
      ? card("記事は完成しています", "コピーしてブログに貼れます。あとから直したら、もう一度「完成にする」を押します。", undefined, true)
      : card("タイトルを確かめて「完成にする」を押してください", "完成にすると、直した内容があなたの好みの学習に使われます。");
  return null;
}

/** The finished body, to read: as it will look, in Markdown, or in はてな記法. */
function ArticleReader(props: { title: string; markdown: string; hatena?: { heading_space: boolean; list_space: boolean }; label: string }) {
  const [show, setShow] = useState<"preview" | Format>("preview");
  if (!props.markdown) return null;
  return (
    <section className="card reader">
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>{props.label}</h2>
        <span className="muted">{[...props.markdown].length.toLocaleString()} 字</span>
        <span className="spacer" />
        <span className="view-toggle">
          {(["preview", "markdown", "hatena"] as const).map((k) => (
            <button key={k} type="button" className={show === k ? "on" : ""} onClick={() => setShow(k)}>
              {k === "preview" ? "プレビュー" : FORMATS[k]}
            </button>
          ))}
        </span>
      </div>
      {show === "preview" ? (
        <article className="article preview reader-body">
          <h1>{props.title}</h1>
          {splitBlocks(props.markdown).map((b, i) => (
            <div key={i} className="reader-block">
              <MarkdownBlock text={b} />
            </div>
          ))}
        </article>
      ) : (
        <pre className="article">{show === "hatena" ? toHatena(props.markdown, props.hatena) : props.markdown}</pre>
      )}
    </section>
  );
}

/** What changed from the version before: changed paragraphs with the changed words marked;
 * unchanged paragraphs fold into a line unless asked for. */
function Diff({ before, after }: { before: string; after: string }) {
  const [all, setAll] = useState(false);
  const ops = diffBlocks(splitBlocks(before), splitBlocks(after));
  const changed = ops.filter((o) => o.t !== "eq").length;
  const out: React.ReactNode[] = [];
  let run: string[] = [];
  const flush = (key: string) => {
    if (!run.length) return;
    if (all) run.forEach((t, i) => out.push(<div key={`${key}-${i}`} className="d-block d-eq">{t}</div>));
    else out.push(<div key={key} className="d-fold">⋯ 変わっていない段落 {run.length} 個</div>);
    run = [];
  };
  ops.forEach((o: BlockOp, i) => {
    if (o.t === "eq") return void run.push(o.text);
    flush(`f${i}`);
    if (o.t === "change") {
      out.push(
        <div key={i} className="d-block d-change">
          <span className="d-mark">変更</span>
          {o.segs.map((g, k) => (g.t === "eq" ? <span key={k}>{g.v}</span> : g.t === "del" ? <del key={k}>{g.v}</del> : <ins key={k}>{g.v}</ins>))}
        </div>,
      );
    } else if (o.t === "ins") {
      out.push(
        <div key={i} className="d-block d-ins">
          <span className="d-mark">追加</span>
          {o.text}
        </div>,
      );
    } else {
      out.push(
        <div key={i} className="d-block d-del">
          <span className="d-mark">削除</span>
          <del>{o.text}</del>
        </div>,
      );
    }
  });
  flush("end");
  return (
    <div className="diff">
      <div className="toolbar">
        <strong>前の版との違い</strong>
        <span className="muted">{changed ? `${ops.length} 段落のうち ${changed} か所が変わりました` : "違いはありません"}</span>
        <span className="spacer" />
        <span className="d-legend">
          <del>消した文字</del> <ins>足した文字</ins>
        </span>
        <label className="option" style={{ margin: 0 }}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> 変わっていない段落も表示
        </label>
      </div>
      {out}
    </div>
  );
}
