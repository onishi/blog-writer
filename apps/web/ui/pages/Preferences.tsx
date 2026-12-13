// Deciding the preferences learned from proofreading (Phase 7-C, ADR 0017). The candidates
// live in the local learning database: `bw sync-preferences` pushes them here and applies the
// decisions made on this screen, so a decision shows as waiting until it has run.

import { useState } from "react";
import { api } from "../api.ts";
import { Err, useAction, useApi } from "../hooks.tsx";

interface Evidence {
  draft_id: string;
  origin: "explicit" | "inferred";
  before: string | null;
  after: string | null;
  instruction: string | null;
  reason: string | null;
}
interface Decision {
  id: string;
  action: string;
  text: string | null;
  mode: number | null;
  era: string | null;
  replace: number;
  applied_at: string | null;
  result: string | null;
}
interface Candidate {
  id: string;
  kind: string;
  text: string;
  status: "pending" | "approved" | "rejected" | "disabled";
  mode: number | null;
  era: string | null;
  detail: {
    kind_label: string;
    drafts: number;
    explicit: number;
    conflicts: string[];
    note: string | null;
    evidence_total: number;
    evidence: Evidence[];
    where: { modes: { mode: number | null; n: number }[]; eras: { era: string; n: number }[] };
  };
  decisions: Decision[];
}
interface ListView {
  pushed_at: string | null;
  candidates: Candidate[];
}
interface Mode {
  index: number;
  name: string;
}

const STATUS: Record<Candidate["status"], [string, string]> = {
  pending: ["承認待ち", "warn"],
  approved: ["承認済み", "ok"],
  rejected: ["却下", "bad"],
  disabled: ["止めている", ""],
};
const ACTION: Record<string, string> = { approve: "承認", reject: "却下", disable: "止める", enable: "戻す", edit: "文面を直す", scope: "範囲を変える" };
const TABS = [
  ["pending", "承認待ち"],
  ["approved", "承認済み"],
  ["other", "止めた・却下"],
] as const;

export function PreferenceReview({ modes, eras }: { modes: Mode[]; eras: string[] }) {
  const r = useApi<ListView>("/preferences");
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("pending");
  const modeName = (m: number | null) => (m === null ? "不明" : (modes.find((x) => x.index === m)?.name ?? `モード ${m}`));
  const scopeLabel = (mode: number | null, era: string | null) =>
    mode === null && era === null ? "すべての記事" : [mode !== null ? `「${modeName(mode)}」` : null, era !== null ? `${era} の記事` : null].filter(Boolean).join("・");
  if (r.error) return <Err error={r.error} />;
  if (!r.data) return <p className="muted">読み込んでいます…</p>;
  const all = r.data.candidates;
  const byTab = (t: string) => all.filter((c) => (t === "other" ? c.status === "rejected" || c.status === "disabled" : c.status === t));
  const waiting = all.reduce((n, c) => n + c.decisions.filter((d) => !d.applied_at).length, 0);
  const textOf = new Map(all.map((c) => [c.id, c.text]));
  return (
    <>
      <p className="muted">
        {r.data.pushed_at ? `手元から最後に届いたのは ${new Date(r.data.pushed_at).toLocaleString("ja-JP")}。` : "まだ手元から届いていません。"}
        ここで決めたことは、手元で <code>bw sync-preferences</code> を実行すると学習に反映され、<code>bw export</code> → <code>bw deploy</code> で記事に使われます。
      </p>
      {waiting > 0 && (
        <p>
          <span className="badge warn">手元に未反映 {waiting} 件</span> <span className="muted">手元で <code>bw sync-preferences</code> を実行してください。</span>
        </p>
      )}
      {!all.length ? (
        <p className="muted">候補がありません。手元で `bw pull-feedback` → `bw learn-feedback` → `bw sync-preferences` を実行すると届きます。</p>
      ) : (
        <>
          <div className="view-toggle" style={{ marginBottom: 12 }}>
            {TABS.map(([k, label]) => (
              <button key={k} type="button" className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
                {label}（{byTab(k).length}）
              </button>
            ))}
          </div>
          {byTab(tab).length === 0 && <p className="muted">ありません。</p>}
          {byTab(tab).map((c) => (
            <PreferenceCard key={c.id} c={c} modes={modes} eras={eras} modeName={modeName} scopeLabel={scopeLabel} textOf={textOf} onView={r.setData} />
          ))}
        </>
      )}
    </>
  );
}

function PreferenceCard(props: {
  c: Candidate;
  modes: Mode[];
  eras: string[];
  modeName: (m: number | null) => string;
  scopeLabel: (mode: number | null, era: string | null) => string;
  textOf: Map<string, string>;
  onView: (v: ListView) => void;
}) {
  const { c } = props;
  const act = useAction();
  const [wording, setWording] = useState<string | null>(null);
  const [scope, setScope] = useState<{ mode: string; era: string } | null>(null);
  const [replace, setReplace] = useState(false);
  const decide = (body: object) =>
    act.run(async () => {
      props.onView(await api(`/preferences/${c.id}/decide`, { body }));
      setWording(null);
      setScope(null);
    });
  const cancel = (did: string) => act.run(async () => props.onView(await api(`/preferences/decisions/${did}`, { method: "DELETE" })));
  const open = c.decisions.filter((d) => !d.applied_at);
  const failed = c.decisions.filter((d) => d.applied_at && d.result !== "ok");
  const known = c.detail.where.modes.filter((m) => m.mode !== null);
  const suggest = known.length === 1 && c.detail.where.modes.length === 1 && c.mode === null ? known[0].mode : null;
  const [label, tone] = STATUS[c.status];
  return (
    <div className={`card pref ${c.status}`}>
      <div className="row card-head">
        <span className={`badge ${tone}`}>{label}</span>
        <span className="muted">{c.detail.kind_label}</span>
        <span className="muted">・使う範囲：{props.scopeLabel(c.mode, c.era)}</span>
        <span className="spacer" />
        {!open.length && c.status === "pending" && (
          <>
            <button className="primary" disabled={act.busy} onClick={() => decide({ action: "approve", replace })}>
              承認
            </button>
            <button disabled={act.busy} onClick={() => setWording(wording === null ? c.text : null)}>
              文面を直して承認
            </button>
            <button disabled={act.busy} onClick={() => decide({ action: "reject" })}>
              却下
            </button>
          </>
        )}
        {!open.length && c.status === "approved" && (
          <>
            <button disabled={act.busy} onClick={() => setWording(wording === null ? c.text : null)}>
              文面を直す
            </button>
            <button disabled={act.busy} onClick={() => decide({ action: "disable" })} title="記事に使うのをやめます（あとで戻せます）">
              止める
            </button>
          </>
        )}
        {!open.length && c.status === "disabled" && (
          <button disabled={act.busy} onClick={() => decide({ action: "enable", replace })}>
            戻す
          </button>
        )}
        {!open.length && c.status === "rejected" && (
          <button disabled={act.busy} onClick={() => decide({ action: "approve", replace })}>
            やはり承認
          </button>
        )}
      </div>
      <p className="pref-text">{c.text}</p>
      {open.map((d) => (
        <p key={d.id} className="pref-wait">
          <span className="badge warn">手元に未反映</span> {ACTION[d.action] ?? d.action}
          {d.text ? `「${d.text}」` : ""}
          {d.action === "scope" ? `：${props.scopeLabel(d.mode, d.era)}` : ""}
          {d.replace ? "（ぶつかる好みを止めて置き換える）" : ""}{" "}
          <button type="button" className="link" disabled={act.busy} onClick={() => cancel(d.id)}>
            取り消す
          </button>
        </p>
      ))}
      {failed.map((d) => (
        <p key={d.id} className="error">
          {ACTION[d.action] ?? d.action}を反映できませんでした：{d.result?.includes("conflicts") ? "承認済みの好みとぶつかります。「置き換える」にチェックして、もう一度決めてください。" : d.result}{" "}
          <button type="button" className="link" disabled={act.busy} onClick={() => cancel(d.id)}>
            消す
          </button>
        </p>
      ))}
      {c.detail.conflicts.length > 0 && (
        <div className="pref-conflict">
          <span className="muted">ぶつかる好み：</span>
          {c.detail.conflicts.map((id) => props.textOf.get(id) ?? id).join("／")}
          {(c.status === "pending" || c.status === "rejected" || c.status === "disabled") && (
            <label className="option" style={{ margin: "0 0 0 8px" }}>
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> 承認済みのほうを止めて置き換える
            </label>
          )}
        </div>
      )}
      {wording !== null && (
        <div className="revise">
          <textarea rows={2} value={wording} onChange={(e) => setWording(e.target.value)} />
          <div className="row">
            <button
              className="primary"
              disabled={act.busy || !wording.trim()}
              onClick={() => decide(c.status === "approved" ? { action: "edit", text: wording } : { action: "approve", text: wording, replace })}
            >
              {c.status === "approved" ? "この文面にする" : "この文面で承認"}
            </button>
            <button type="button" className="ghost" onClick={() => setWording(null)}>
              やめる
            </button>
          </div>
        </div>
      )}
      <div className="pref-where muted">
        根拠 {c.detail.drafts} 記事{c.detail.explicit ? `（本人の指示 ${c.detail.explicit}）` : "（直し方から推定）"}・書いたモード{" "}
        {c.detail.where.modes.map((m) => `${props.modeName(m.mode)} ${m.n}`).join("、") || "—"}
        {c.detail.where.eras.length ? `・時期 ${c.detail.where.eras.map((e) => `${e.era} ${e.n}`).join("、")}` : ""}
      </div>
      {(c.status === "pending" || c.status === "approved") && !open.length && (
        <div className="row pref-scope">
          {suggest !== null && (
            <button type="button" disabled={act.busy} onClick={() => decide({ action: "scope", mode: suggest, era: c.era })}>
              根拠はすべて「{props.modeName(suggest)}」：このモードだけにする
            </button>
          )}
          {scope === null ? (
            <button type="button" className="link" onClick={() => setScope({ mode: c.mode === null ? "" : String(c.mode), era: c.era ?? "" })}>
              使う範囲を変える
            </button>
          ) : (
            <>
              <select value={scope.mode} onChange={(e) => setScope({ ...scope, mode: e.target.value })} style={{ width: "auto" }}>
                <option value="">すべてのモード</option>
                {props.modes.map((m) => (
                  <option key={m.index} value={m.index}>
                    {m.name}
                  </option>
                ))}
              </select>
              <select value={scope.era} onChange={(e) => setScope({ ...scope, era: e.target.value })} style={{ width: "auto" }}>
                <option value="">すべての時期</option>
                {props.eras.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </select>
              <button
                className="primary"
                disabled={act.busy}
                onClick={() => decide({ action: "scope", mode: scope.mode === "" ? null : Number(scope.mode), era: scope.era === "" ? null : scope.era })}
              >
                この範囲にする
              </button>
              <button type="button" className="ghost" onClick={() => setScope(null)}>
                やめる
              </button>
            </>
          )}
        </div>
      )}
      <details className="optional">
        <summary>
          根拠を見る（{c.detail.evidence_total} 件{c.detail.evidence_total > c.detail.evidence.length ? `、うち ${c.detail.evidence.length} 件を表示` : ""}）
        </summary>
        {c.detail.evidence.map((e, i) => (
          <div key={i} className="pref-evidence">
            <div className="muted">
              {e.origin === "explicit" ? "本人の指示" : "直し方から推定"}
              {e.instruction ? `：「${e.instruction}」` : ""}
              <a href={`#/drafts/${e.draft_id}`} style={{ marginLeft: 8 }}>
                記事を開く
              </a>
            </div>
            {e.before && <div className="d-block d-del">{e.before}</div>}
            {e.after && <div className="d-block d-ins">{e.after}</div>}
            {e.reason && <div className="muted">理由：{e.reason}</div>}
          </div>
        ))}
      </details>
      <Err error={act.error} />
    </div>
  );
}
