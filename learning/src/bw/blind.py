"""Blind comparison by the author (Phase 2-D).

`export` writes one self-contained HTML file: for each eval task, the brief and every
condition's newest generation, labelled A, B, C, ... in a shuffled order. The page holds
generation ids only, never condition names, so its source does not give the answer away.
The author ranks the candidates, marks facts that are wrong or not in the brief, and saves
a JSON file. `import_answers` maps the ids back to conditions and stores each task as a
judgment (rubric `human-1`, model `human`), so `judge.report` summarizes it like the LLM's.
"""

from __future__ import annotations

import html
import json
import random
import sqlite3

from .evaluation import _tasks, brief_prompt, latest_dataset
from .ids import now, sha256, ulid
from .judge import LABELS, _latest_generations

HUMAN_VERSION = "human-1"


def _order(task_id: str, conditions: list[str]) -> list[str]:
    order = sorted(conditions)
    random.Random(sha256(f"{task_id}:{HUMAN_VERSION}")).shuffle(order)
    return order


def collect(
    conn: sqlite3.Connection,
    dataset_id: str | None = None,
    conditions: list[str] | None = None,
    include_flagged: bool = False,
) -> dict:
    dataset_id = dataset_id or latest_dataset(conn)
    tasks = []
    for task in _tasks(conn, dataset_id, include_flagged):
        gens = _latest_generations(conn, task["id"])
        conds = conditions or sorted(gens)
        if len(conds) < 2 or any(c not in gens for c in conds):
            continue
        original = conn.execute(
            "SELECT title, normalized_body FROM source_articles WHERE id = ?",
            (task["article_id"],),
        ).fetchone()
        tasks.append(
            {
                "task_id": task["id"],
                "brief": brief_prompt(json.loads(task["brief"])),
                "original_title": original["title"],
                "original": original["normalized_body"],
                "candidates": [
                    {"label": LABELS[i], "generation_id": gens[c]["id"], "text": gens[c]["output"]}
                    for i, c in enumerate(_order(task["id"], conds))
                ],
            }
        )
    return {"version": HUMAN_VERSION, "dataset_id": dataset_id, "tasks": tasks}


def export(conn: sqlite3.Connection, **kwargs) -> tuple[str, int]:
    """The HTML page and the number of tasks in it."""
    data = collect(conn, **kwargs)
    payload = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    page = PAGE.replace("__DATA__", payload).replace(
        "__TITLE__", html.escape(f"ブラインド比較 {data['dataset_id']}")
    )
    return page, len(data["tasks"])


def import_answers(conn: sqlite3.Connection, answers: dict) -> dict:
    """Store answered tasks. Returns counts; an answer stored before is skipped."""
    if answers.get("version") != HUMAN_VERSION:
        raise ValueError(f"not a {HUMAN_VERSION} answer file")
    dataset_id = answers["dataset_id"]
    stored = skipped = 0
    for ans in answers["answers"]:
        task_id = ans["task_id"]
        # any generation of this task counts, also one replaced after the export
        marks = ",".join("?" * len(ans["ranking"]))
        rows = conn.execute(
            f"SELECT id, condition FROM generation_runs WHERE target_id = ? AND id IN ({marks})",
            (task_id, *ans["ranking"]),
        ).fetchall()
        cond_of = {r["id"]: r["condition"] for r in rows}
        if len(cond_of) != len(ans["ranking"]) or len(set(cond_of.values())) != len(cond_of):
            raise ValueError(f"{task_id}: the answer names generations this task does not have")
        labels = ans.get("labels", {})
        cands = [
            {"label": labels.get(g, ""), "condition": cond_of[g], "generation_id": g}
            for g in ans["ranking"]
        ]
        out = {
            "scores": {
                cond_of[g]: {
                    "fabricated": ["本人の指摘"] if g in ans.get("fabricated", []) else [],
                    "note": ans.get("notes", {}).get(g, ""),
                }
                for g in ans["ranking"]
            },
            "ranking": [cond_of[g] for g in ans["ranking"]],
        }
        input_hash = sha256(json.dumps(ans, sort_keys=True, ensure_ascii=False))
        if conn.execute(
            "SELECT 1 FROM judgments WHERE task_id = ? AND round = 0 AND input_hash = ?",
            (task_id, input_hash),
        ).fetchone():
            skipped += 1
            continue
        with conn:
            conn.execute(
                "INSERT INTO judgments (id, dataset_id, task_id, round, rubric_version, model,"
                " input_hash, candidates, output, llm_call_id, created_at)"
                " VALUES (?, ?, ?, 0, ?, 'human', ?, ?, ?, NULL, ?)",
                (
                    ulid("jdg"),
                    dataset_id,
                    task_id,
                    HUMAN_VERSION,
                    input_hash,
                    json.dumps(cands),
                    json.dumps(out, ensure_ascii=False),
                    now(),
                ),
            )
        stored += 1
    return {"dataset_id": dataset_id, "stored": stored, "skipped": skipped}


PAGE = r"""<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --accent: #2563eb; }
  body { font-family: system-ui, sans-serif; margin: 0; line-height: 1.6; }
  header { position: sticky; top: 0; background: Canvas; border-bottom: 1px solid var(--line);
           padding: .6rem 1rem; display: flex; gap: 1rem; align-items: center; z-index: 1; }
  header h1 { font-size: 1rem; margin: 0; flex: 1; }
  main { padding: 1rem; max-width: 1600px; margin: 0 auto; }
  nav { display: flex; gap: .5rem; align-items: center; margin-bottom: 1rem; }
  .brief, .original { white-space: pre-wrap; background: #8881; padding: .6rem .8rem;
                      border-radius: 6px; font-size: .9rem; }
  details { margin: .5rem 0 1rem; }
  .cands { display: grid; gap: 1rem;
           grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); }
  .cand { border: 1px solid var(--line); border-radius: 8px;
          display: flex; flex-direction: column; }
  .cand h2 { font-size: 1rem; margin: 0; padding: .4rem .8rem;
             border-bottom: 1px solid var(--line); }
  .text { white-space: pre-wrap; padding: .6rem .8rem; font-size: .92rem; max-height: 70vh;
          overflow: auto; flex: 1; }
  .form { border-top: 1px solid var(--line); padding: .5rem .8rem; display: grid; gap: .3rem; }
  .form input[type=text] { width: 100%; box-sizing: border-box; }
  .rank button { min-width: 2.2rem; }
  .rank button.on { background: var(--accent); color: white; }
  .bad { color: #c2410c; font-size: .9rem; }
  button { font: inherit; padding: .2rem .7rem; cursor: pointer; }
  .done { color: #15803d; }
</style>
</head>
<body>
<header>
  <h1>ブラインド比較：どれがいちばん自分らしいか</h1>
  <span id="progress"></span>
  <button id="save">回答を保存</button>
</header>
<main>
  <p>同じ依頼から別々の方法で書かせた記事です。どの方法かは伏せてあります。
  自分らしい順に 1 位から順位を付け、依頼にない事実や間違った事実があれば印を付けてください。
  回答はこのブラウザに自動で残ります。終わったら「回答を保存」で JSON を保存し、
  <code>bw blind-import</code> で取り込みます。途中までの回答も保存できます。</p>
  <nav>
    <button id="prev">← 前</button>
    <select id="jump"></select>
    <button id="next">次 →</button>
    <span id="state"></span>
  </nav>
  <div id="task"></div>
</main>
<script>
const DATA = __DATA__;
const KEY = "bw-blind:" + DATA.dataset_id;
const store = JSON.parse(localStorage.getItem(KEY) || "{}");
let cur = 0;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
}
function ans(t) {
  return store[t.task_id] ||= { ranks: {}, fabricated: [], notes: {} };
}
function complete(t) {
  const r = Object.values(ans(t).ranks);
  return r.length === t.candidates.length && new Set(r).size === r.length;
}
function save() { localStorage.setItem(KEY, JSON.stringify(store)); refresh(); }

function refresh() {
  const n = DATA.tasks.filter(complete).length;
  document.getElementById("progress").textContent = `${n} / ${DATA.tasks.length} 件回答済み`;
  const jump = document.getElementById("jump");
  [...jump.options].forEach((o, i) => {
    const t = DATA.tasks[i];
    o.textContent = `${i + 1}. ${t.original_title}${complete(t) ? " ✓" : ""}`;
  });
  const t = DATA.tasks[cur];
  const s = document.getElementById("state");
  s.textContent = complete(t) ? "回答済み" : "順位をすべて付けてください";
  s.className = complete(t) ? "done" : "";
}

function render() {
  const t = DATA.tasks[cur];
  const a = ans(t);
  const n = t.candidates.length;
  const box = document.getElementById("task");
  box.replaceChildren(
    el("h2", {}, `${cur + 1}. 依頼`),
    el("div", { class: "brief" }, t.brief),
    el("details", {}, el("summary", {}, `元の記事：${t.original_title}`),
       el("div", { class: "original" }, t.original)),
    el("div", { class: "cands" }, ...t.candidates.map(c => {
      const rank = el("div", { class: "rank" }, "順位 ");
      for (let r = 1; r <= n; r++) {
        rank.append(el("button", {
          class: a.ranks[c.generation_id] === r ? "on" : "",
          onclick: () => {
            for (const [g, v] of Object.entries(a.ranks)) if (v === r) delete a.ranks[g];
            a.ranks[c.generation_id] = r; save(); render();
          },
        }, String(r)), " ");
      }
      const fab = el("input", { type: "checkbox", onchange: e => {
        a.fabricated = a.fabricated.filter(g => g !== c.generation_id);
        if (e.target.checked) a.fabricated.push(c.generation_id);
        save();
      }});
      fab.checked = a.fabricated.includes(c.generation_id);
      const note = el("input", { type: "text", placeholder: "メモ（任意）", oninput: e => {
        a.notes[c.generation_id] = e.target.value; save();
      }});
      note.value = a.notes[c.generation_id] || "";
      return el("section", { class: "cand" },
        el("h2", {}, c.label),
        el("div", { class: "text" }, c.text),
        el("div", { class: "form" }, rank,
           el("label", { class: "bad" }, fab, " 依頼にない／間違った事実がある"), note));
    })),
  );
  document.getElementById("jump").value = cur;
  refresh();
}

function download() {
  const answers = DATA.tasks.filter(complete).map(t => {
    const a = ans(t);
    return {
      task_id: t.task_id,
      ranking: Object.entries(a.ranks).sort((x, y) => x[1] - y[1]).map(([g]) => g),
      labels: Object.fromEntries(t.candidates.map(c => [c.generation_id, c.label])),
      fabricated: a.fabricated,
      notes: Object.fromEntries(Object.entries(a.notes).filter(([, v]) => v)),
    };
  });
  const blob = new Blob([JSON.stringify({ version: DATA.version, dataset_id: DATA.dataset_id,
    answers }, null, 2)], { type: "application/json" });
  const link = el("a", { href: URL.createObjectURL(blob),
                         download: `blind-answers-${DATA.dataset_id}.json` });
  link.click();
}

const jump = document.getElementById("jump");
DATA.tasks.forEach((t, i) => jump.append(el("option", { value: i }, "")));
jump.onchange = () => { cur = +jump.value; render(); window.scrollTo(0, 0); };
document.getElementById("prev").onclick = () => { if (cur > 0) { cur--; render(); } };
document.getElementById("next").onclick = () => {
  if (cur < DATA.tasks.length - 1) { cur++; render(); window.scrollTo(0, 0); }
};
document.getElementById("save").onclick = download;
if (DATA.tasks.length) render();
else document.getElementById("task").textContent = "比べられるタスクがありません。";
</script>
</body>
</html>
"""
