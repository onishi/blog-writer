"""Release check on the final test split, and the evaluation history (Phase 3).

`check` is the only code that reads test articles. It builds tasks from the test split,
writes them with the plain LLM, references only, and the active profile, then measures and
judges them like the validation set. Every read of the test split is logged by
`corpus.held_out_articles`, and every check is a `release_check` job, so the record shows
how often the test set was looked at. Use it when a profile is to be released, not while
tuning: tuning on what it shows would make it one more validation set.

`history` lists the stored evaluations, comparisons and release checks in time order.
"""

from __future__ import annotations

import json
import sqlite3

from . import evaluation, experiment, generate, judge, llm
from .evaluation import _finish_job, _start_job, active_profile

CONDITIONS = ("plain_llm", "rag_only", "profile_rag")


def uses(conn: sqlite3.Connection) -> int:
    """How many release checks have read the test split."""
    return conn.execute(
        "SELECT COUNT(*) FROM learning_jobs WHERE type = 'release_check'"
    ).fetchone()[0]


def decide(stats: dict, rep: dict) -> tuple[bool, list[str]]:
    """Pass if the profile beats both baselines in the judge's ranking and on statistics."""
    reasons, ok = [], True
    s, pairs = rep["summary"], rep["pairs"]
    if not all(c in s for c in CONDITIONS):
        return False, ["not every condition was judged"]
    over_plain = 1 - pairs.get("plain_llm > profile_rag", 1.0)
    over_rag = pairs.get("profile_rag > rag_only", 0.0)
    for name, share in (("plain_llm", over_plain), ("rag_only", over_rag)):
        good = share > 0.5
        ok &= good
        reasons.append(f"judge preferred profile_rag over {name} in {share:.0%} of rounds")
    best = min(CONDITIONS, key=lambda c: s[c]["rank"])
    ok &= best == "profile_rag"
    reasons.append(f"best mean rank: {best}")
    d = stats["summary"]
    closer = d["profile_rag"]["overall"] < d["plain_llm"]["overall"]
    ok &= closer
    reasons.append(
        f"statistical distance profile_rag {d['profile_rag']['overall']:.3f}"
        f" vs plain_llm {d['plain_llm']['overall']:.3f}"
    )
    return ok, reasons


def check(
    conn: sqlite3.Connection,
    provider: llm.Provider,
    rounds: int = judge.DEFAULT_ROUNDS,
    max_calls: int | None = None,
) -> dict:
    profile_id = active_profile(conn)
    if profile_id is None:
        raise RuntimeError("no active profile to check")
    job_id = _start_job(conn, "release_check", {"profile_id": profile_id})
    calls, failed = 0, []

    def left() -> int | None:
        return None if max_calls is None else max(0, max_calls - calls)

    def tally(r) -> None:
        nonlocal calls, failed
        calls += r.calls
        failed += r.failed

    made = evaluation.make_eval_tasks(
        conn, provider, source="test", allow_test=True, max_calls=left()
    )
    tally(made)
    ds = made.dataset_id
    tally(evaluation.run_baseline(conn, provider, ds, max_calls=left(), allow_test=True))
    for cond in ("rag_only", "profile_rag"):
        tally(generate.run(conn, provider, cond, ds, max_calls=left(), allow_test=True))
    tally(
        judge.run(conn, provider, ds, list(CONDITIONS), rounds, max_calls=left(), allow_test=True)
    )
    stats = evaluation.evaluate(conn, ds, allow_test=True)
    rep = judge.report(conn, ds)
    if failed or not rep["judgments"]:
        passed, reasons = False, ["incomplete: some calls failed or were not made"]
    else:
        passed, reasons = decide(stats, rep)
    out = {
        "dataset_id": ds,
        "profile_id": profile_id,
        "passed": passed,
        "reasons": reasons,
        "tasks": stats["tasks"],
        "calls": calls,
        "failed": failed,
        "versions": experiment.current_versions(),
        "stats": {c: stats["summary"][c]["overall"] for c in stats["summary"]},
        "judge": {
            c: {"overall": s.get("overall"), "rank": s["rank"], "first": s["first"]}
            for c, s in rep["summary"].items()
        },
        "uses": uses(conn),
    }

    class _Result:  # what _finish_job reads
        def __init__(self):
            self.failed = failed

        def as_dict(self):
            return {k: v for k, v in out.items() if k != "failed"}

    _finish_job(conn, job_id, _Result())
    return out


def history(conn: sqlite3.Connection) -> list[dict]:
    """Stored evaluations, profile comparisons and release checks, oldest first."""
    items = []
    for r in conn.execute(
        "SELECT e.*, d.split FROM evaluation_runs e"
        " LEFT JOIN eval_datasets d ON d.id = e.dataset_id ORDER BY e.created_at, e.rowid"
    ):
        config = json.loads(r["configuration"])
        metrics = json.loads(r["metrics"])
        kind = config.get("kind", "stats")
        if kind == "stats":
            values = {c: m["overall"] for c, m in metrics.items()}
        else:
            values = {
                c: {"overall": m.get("overall"), "first": m["first"]}
                for c, m in metrics.get("summary", {}).items()
            }
        items.append(
            {
                "at": r["created_at"],
                "kind": kind,
                "dataset_id": r["dataset_id"],
                "split": r["split"],
                "profile_id": config.get("profile_id"),
                "values": values,
            }
        )
    for c in experiment.comparisons(conn):
        items.append(
            {
                "at": c["created_at"],
                "kind": "comparison",
                "candidate_id": c["candidate_id"],
                "baseline_id": c["baseline_id"],
                "verdict": c["verdict"],
                "values": c["metrics"]["pooled"],
            }
        )
    for r in conn.execute(
        "SELECT * FROM learning_jobs WHERE type = 'release_check' ORDER BY created_at, rowid"
    ):
        p = json.loads(r["progress"])
        items.append(
            {
                "at": r["created_at"],
                "kind": "release_check",
                "profile_id": json.loads(r["params"]).get("profile_id"),
                "passed": p.get("passed"),
                "values": {"stats": p.get("stats"), "judge": p.get("judge")},
            }
        )
    return sorted(items, key=lambda i: i["at"])
