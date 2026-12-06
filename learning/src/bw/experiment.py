"""Profile versions: compare, promote, roll back (Phase 3).

A new profile starts as a draft (`profile.build`, `profile.derive`). `compare` writes the
draft's articles for the fixed eval sets next to the active profile's, measures both against
the originals (statistical distance) and has the LLM judge pick between the two, blind, in
two orders. A comparison that does not find the draft worse stages it; `promote` makes a
staged profile active only if such a comparison against the profile active now exists and
was made with the current prompt and selection versions. `rollback` restores the profile
that the active one replaced.

The final test split never enters this loop: comparisons refuse datasets that are not
validation or train leave-one-out sets, and test articles are read only by release checks
(`corpus.held_out_articles(..., allow_test=True)`), which log every read.
Thresholds: ADR 0008.
"""

from __future__ import annotations

import json
import sqlite3
import statistics
from dataclasses import dataclass, field

from . import features, generate, judge, llm, profile
from .evaluation import _profile_eras, _tasks, era_of, latest_generations
from .ids import now, ulid
from .normalize import markdown_to_segments

PAIR_RUBRIC = f"{judge.RUBRIC_VERSION}:pair"
CONDITION = "profile_rag"
OPTIMIZATION_SPLITS = ("validation", "train_loo")

# ADR 0008. Worse if any holds; better if the judge prefers the candidate this often and
# nothing is worse; otherwise the same.
WIN_WORSE = 0.4  # candidate ranked first in fewer rounds than this
WIN_BETTER = 0.6
DISTANCE_WORSE = 0.03  # mean statistical distance grows by more than this
FABRICATED_WORSE = 0.3  # the judge finds this many more unrequested facts per article


@dataclass
class Comparison:
    id: str
    candidate_id: str
    baseline_id: str
    verdict: str
    reasons: list[str]
    metrics: dict
    staged: bool = False
    calls: int = 0
    failed: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return self.__dict__


def current_versions() -> dict:
    return {
        "generate": generate.GENERATE_PROMPT_VERSION,
        "render": profile.RENDER_VERSION,
        "references": generate.REFERENCES_VERSION,
        "rubric": PAIR_RUBRIC,
        "features": features.FEATURE_VERSION,
    }


def default_datasets(conn: sqlite3.Connection) -> list[str]:
    """The newest validation set and the newest train leave-one-out set."""
    out = []
    for split in OPTIMIZATION_SPLITS:
        row = conn.execute(
            "SELECT id FROM eval_datasets WHERE split = ? ORDER BY created_at DESC, id LIMIT 1",
            (split,),
        ).fetchone()
        if row:
            out.append(row[0])
    if not out:
        raise RuntimeError("no eval dataset; run `bw make-eval-tasks` first")
    return out


def _check_dataset(conn: sqlite3.Connection, dataset_id: str) -> str:
    row = conn.execute("SELECT split FROM eval_datasets WHERE id = ?", (dataset_id,)).fetchone()
    if row is None:
        raise ValueError(f"no eval dataset {dataset_id}")
    if row["split"] not in OPTIMIZATION_SPLITS:
        raise ValueError(
            f"{dataset_id} is a {row['split']} set; profile comparisons use only"
            f" {', '.join(OPTIMIZATION_SPLITS)} (the test split is for release checks)"
        )
    return row["split"]


def _mean(values: list[float]) -> float | None:
    return statistics.fmean(values) if values else None


def _summarize(rows: list[dict], outs: list[dict]) -> dict:
    """rows: per task distances; outs: judge rounds keyed candidate/baseline."""
    pairs = [(r["candidate"], r["baseline"]) for r in rows]
    return {
        "tasks": len(rows),
        "rounds": len(outs),
        "distance": {
            "candidate": _mean([a for a, _ in pairs]),
            "baseline": _mean([b for _, b in pairs]),
        },
        "closer_share": _mean([1.0 if a < b else 0.0 for a, b in pairs]),
        "win": _mean([1.0 if o["ranking"][0] == "candidate" else 0.0 for o in outs]),
        "overall": {
            k: _mean([o["scores"][k]["overall"] for o in outs]) for k in ("candidate", "baseline")
        },
        "fabricated": {
            k: _mean([len(o["scores"][k]["fabricated"]) for o in outs])
            for k in ("candidate", "baseline")
        },
    }


def verdict(m: dict) -> tuple[str, list[str]]:
    """'better', 'same' or 'worse' from pooled metrics, with the reasons."""
    reasons = []
    if m["win"] is None or m["distance"]["candidate"] is None:
        return "incomplete", ["no judged tasks"]
    if m["win"] < WIN_WORSE:
        reasons.append(
            f"judge preferred the candidate in {m['win']:.0%} of rounds (< {WIN_WORSE:.0%})"
        )
    d = m["distance"]["candidate"] - m["distance"]["baseline"]
    if d > DISTANCE_WORSE:
        reasons.append(f"statistical distance grew by {d:.3f} (> {DISTANCE_WORSE})")
    f = m["fabricated"]["candidate"] - m["fabricated"]["baseline"]
    if f > FABRICATED_WORSE:
        reasons.append(f"unrequested facts grew by {f:.2f} per article (> {FABRICATED_WORSE})")
    if reasons:
        return "worse", reasons
    if m["win"] >= WIN_BETTER:
        return "better", [f"judge preferred the candidate in {m['win']:.0%} of rounds"]
    return "same", [f"judge preferred the candidate in {m['win']:.0%} of rounds; within margins"]


def compare(
    conn: sqlite3.Connection,
    provider: llm.Provider,
    candidate_id: str,
    baseline_id: str | None = None,
    datasets: list[str] | None = None,
    rounds: int = judge.DEFAULT_ROUNDS,
    budget: int = generate.DEFAULT_BUDGET,
    max_calls: int | None = None,
) -> Comparison:
    cand = profile.load(conn, candidate_id)
    baseline_id = baseline_id or profile.active_id(conn)
    if baseline_id is None:
        raise RuntimeError("no active profile to compare with")
    base = profile.load(conn, baseline_id)
    if cand["id"] == base["id"]:
        raise ValueError("the candidate is the baseline")
    datasets = datasets or default_datasets(conn)
    splits = {d: _check_dataset(conn, d) for d in datasets}

    calls, failed = 0, []

    def left() -> int | None:
        return None if max_calls is None else max(0, max_calls - calls)

    era_names = _profile_eras(conn)
    per_dataset, all_rows, all_outs, incomplete = {}, [], [], 0
    era_rows: dict[str, list] = {}
    era_outs: dict[str, list] = {}
    for ds in datasets:
        for prof_id in (base["id"], cand["id"]):
            r = generate.run(
                conn,
                provider,
                CONDITION,
                ds,
                profile_id=prof_id,
                budget=budget,
                max_calls=left(),
            )
            calls += r.calls
            failed += r.failed
        rows, outs = [], []
        for task in _tasks(conn, ds, include_flagged=False):
            gc = latest_generations(conn, task["id"], cand["id"]).get(CONDITION)
            gb = latest_generations(conn, task["id"], base["id"]).get(CONDITION)
            if not (
                gc
                and gb
                and gc["profile_version"] == cand["id"]
                and gb["profile_version"] == base["id"]
            ):
                incomplete += 1
                continue
            original = conn.execute(
                "SELECT segments, published_at FROM source_articles WHERE id = ?",
                (task["article_id"],),
            ).fetchone()
            era = era_of(era_names, original["published_at"])
            ref = features.extract(json.loads(original["segments"]))
            dist = {
                k: features.distance(features.extract(markdown_to_segments(g["output"])), ref)[
                    "overall"
                ]
                for k, g in (("candidate", gc), ("baseline", gb))
            }
            rows.append(dist)
            era_rows.setdefault(era, []).append(dist)
            jr = judge.JudgeResult(dataset_id=ds)
            task_outs = judge.judge_task(
                conn,
                provider,
                task,
                {"candidate": gc, "baseline": gb},
                rounds,
                jr,
                max_calls=left(),
                rubric_version=PAIR_RUBRIC,
            )
            calls += jr.calls
            failed += jr.failed
            if len(task_outs) < rounds:
                incomplete += 1
            outs += task_outs
            era_outs.setdefault(era, []).extend(task_outs)
        per_dataset[ds] = {"split": splits[ds], **_summarize(rows, outs)}
        all_rows += rows
        all_outs += outs

    pooled = _summarize(all_rows, all_outs)
    result, reasons = verdict(pooled)
    if incomplete and result != "worse":
        # a worse verdict stands on what was judged; anything else needs every task
        result, reasons = "incomplete", [f"{incomplete} tasks not generated or judged", *reasons]
    metrics = {
        "pooled": pooled,
        "datasets": per_dataset,
        "eras": {e: _summarize(era_rows[e], era_outs.get(e, [])) for e in sorted(era_rows)},
        "incomplete": incomplete,
    }
    config = {
        "rounds": rounds,
        "budget": budget,
        "model": provider.model,
        "versions": current_versions(),
        "thresholds": {
            "win_worse": WIN_WORSE,
            "win_better": WIN_BETTER,
            "distance_worse": DISTANCE_WORSE,
            "fabricated_worse": FABRICATED_WORSE,
        },
    }
    comp_id = ulid("cmp")
    staged = False
    with conn:
        conn.execute(
            "INSERT INTO profile_comparisons (id, candidate_id, baseline_id, datasets, config,"
            " metrics, verdict, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                comp_id,
                cand["id"],
                base["id"],
                json.dumps(datasets),
                json.dumps(config),
                json.dumps(metrics),
                result,
                json.dumps(reasons, ensure_ascii=False),
                now(),
            ),
        )
        if result in ("better", "same") and cand["status"] == "draft":
            conn.execute("UPDATE style_profiles SET status = 'staged' WHERE id = ?", (cand["id"],))
            profile.record_event(conn, cand["id"], "stage", "draft", "staged", comp_id)
            staged = True
    return Comparison(
        comp_id, cand["id"], base["id"], result, reasons, metrics, staged, calls, failed
    )


def _status(conn: sqlite3.Connection, profile_id: str) -> str:
    row = conn.execute("SELECT status FROM style_profiles WHERE id = ?", (profile_id,)).fetchone()
    if row is None:
        raise ValueError(f"no profile {profile_id}")
    return row[0]


def promote(conn: sqlite3.Connection, candidate_id: str) -> dict:
    """Make a staged profile active, if a current comparison did not find it worse."""
    status = _status(conn, candidate_id)
    if status != "staged":
        raise ValueError(
            f"{candidate_id} is {status}; only a staged profile can be promoted"
            " (run `bw compare-profiles` first)"
        )
    active = profile.active_id(conn)
    comp = None
    if active:
        comp = conn.execute(
            "SELECT * FROM profile_comparisons WHERE candidate_id = ? AND baseline_id = ?"
            " ORDER BY created_at DESC, rowid DESC LIMIT 1",
            (candidate_id, active),
        ).fetchone()
        if comp is None:
            raise ValueError(f"{candidate_id} was never compared with the active profile {active}")
        if comp["verdict"] not in ("better", "same"):
            raise ValueError(
                f"the latest comparison {comp['id']} found {candidate_id} {comp['verdict']}:"
                f" {'; '.join(json.loads(comp['reasons']))}"
            )
        versions = json.loads(comp["config"])["versions"]
        if versions != current_versions():
            raise ValueError(
                f"comparison {comp['id']} used {versions}, now {current_versions()}; compare again"
            )
        splits = {_check_dataset(conn, d) for d in json.loads(comp["datasets"])}
        if "validation" not in splits:
            raise ValueError(f"comparison {comp['id']} has no validation set; compare again")
    with conn:
        if active:
            conn.execute("UPDATE style_profiles SET status = 'retired' WHERE id = ?", (active,))
            profile.record_event(conn, active, "retire", "active", "retired", comp["id"])
        conn.execute("UPDATE style_profiles SET status = 'active' WHERE id = ?", (candidate_id,))
        profile.record_event(
            conn,
            candidate_id,
            "promote",
            "staged",
            "active",
            comp["id"] if comp else None,
            replaced_id=active,
        )
    return {"active": candidate_id, "retired": active, "comparison": comp["id"] if comp else None}


def rollback(conn: sqlite3.Connection, note: str = "") -> dict:
    """Retire the active profile and restore the one it replaced."""
    active = profile.active_id(conn)
    if active is None:
        raise RuntimeError("no active profile")
    ev = conn.execute(
        # the promotion that made it active: a rollback event would point back at the
        # profile just rolled back, and a second rollback must go further back instead
        "SELECT replaced_id FROM profile_events WHERE profile_id = ? AND action = 'promote'"
        " AND replaced_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1",
        (active,),
    ).fetchone()
    if ev is None:
        raise RuntimeError(f"{active} replaced no profile; nothing to roll back to")
    prev = ev["replaced_id"]
    with conn:
        conn.execute("UPDATE style_profiles SET status = 'retired' WHERE id = ?", (active,))
        profile.record_event(conn, active, "rollback", "active", "retired", note=note)
        before = _status(conn, prev)
        conn.execute("UPDATE style_profiles SET status = 'active' WHERE id = ?", (prev,))
        profile.record_event(
            conn, prev, "rollback", before, "active", replaced_id=active, note=note
        )
    return {"active": prev, "retired": active}


def comparisons(conn: sqlite3.Connection, profile_id: str | None = None) -> list[dict]:
    sql = "SELECT * FROM profile_comparisons"
    params: tuple = ()
    if profile_id:
        sql += " WHERE candidate_id = ? OR baseline_id = ?"
        params = (profile_id, profile_id)
    return [
        {
            **dict(r),
            **{k: json.loads(r[k]) for k in ("datasets", "config", "metrics", "reasons")},
        }
        for r in conn.execute(sql + " ORDER BY created_at, rowid", params)
    ]
