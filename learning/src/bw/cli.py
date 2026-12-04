"""`bw` command line.

Every command is safe to re-run: imports are idempotent, splits never move, and batch
commands skip work that is already done.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from . import cluster, db, evaluation, importer, llm, split, style


def _repo_root() -> Path:
    here = Path.cwd().resolve()
    for p in (here, *here.parents):
        if (p / "learning" / "pyproject.toml").exists():
            return p
    return here


def _db_path(args) -> Path:
    if args.db:
        return Path(args.db)
    if env := os.environ.get("BW_DB"):
        return Path(env)
    return _repo_root() / "datasets" / "bw.sqlite"


def _provider(args) -> llm.Provider:
    cassettes = os.environ.get("BW_CASSETTES") or _repo_root() / "datasets" / "cassettes"
    provider = llm.make_provider(args.provider, args.model, cassettes)
    if provider.name == "fake":
        print(
            "note: provider=fake — outputs are synthetic; use --provider gemini for real results",
            file=sys.stderr,
        )
    return provider


def _print(obj) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2, default=str))


def cmd_import(args, conn) -> int:
    result = importer.import_hatena(
        conn,
        args.file,
        blog_url=args.blog_url,
        name=args.name,
        footer_patterns=args.footer_pattern,
    )
    _print(result.as_dict())
    return 1 if result.failed else 0


def cmd_split(args, conn) -> int:
    ratios = tuple(float(x) for x in args.ratios.split(",")) if args.ratios else None
    if ratios is not None and len(ratios) != 3:
        raise SystemExit("--ratios takes three numbers: train,validation,test")
    result = split.assign_splits(conn, seed=args.seed, ratios=ratios, threshold=args.threshold)
    _print(result.as_dict())
    if result.conflicts:
        print(
            f"warning: {len(result.conflicts)} near-duplicate group(s) span several splits",
            file=sys.stderr,
        )
    return 0


def cmd_make_eval_tasks(args, conn) -> int:
    result = evaluation.make_eval_tasks(
        conn,
        _provider(args),
        limit=args.limit,
        min_chars=args.min_chars,
        max_calls=args.max_calls,
        leakage_threshold=args.leakage_threshold,
    )
    _print(result.as_dict())
    return 1 if result.failed else 0


def cmd_baseline(args, conn) -> int:
    result = evaluation.run_baseline(
        conn,
        _provider(args),
        dataset_id=args.dataset,
        max_calls=args.max_calls,
        include_flagged=args.include_flagged,
    )
    _print(result.as_dict())
    return 1 if result.failed else 0


def cmd_evaluate(args, conn) -> int:
    report = evaluation.evaluate(
        conn, dataset_id=args.dataset, include_flagged=args.include_flagged
    )
    if args.json:
        _print(report)
        return 0
    print(f"evaluation {report['id']}  dataset={report['dataset_id']}  tasks={report['tasks']}")
    print("distance to the original (0 = identical statistics, lower is closer)")
    print(
        f"{'condition':<14}{'n':>4}{'overall':>10}{'endings':>10}{'pronoun':>10}"
        f"{'polite':>10}{'length':>10}"
    )
    for cond, s in report["summary"].items():
        pron = "-" if s["pronouns_js"] is None else f"{s['pronouns_js']:.3f}"
        print(
            f"{cond:<14}{s['n']:>4}{s['overall']:>10.3f}{s['endings_js']:>10.3f}{pron:>10}"
            f"{s['scalar']['polite_share']:>10.3f}{s['length']:>10.3f}"
        )
    return 0


def cmd_extract(args, conn) -> int:
    provider = _provider(args) if args.llm else None
    result = style.extract(conn, provider, min_chars=args.min_chars, max_calls=args.max_calls)
    _print(result.as_dict())
    return 1 if result.failed else 0


def _print_clusters(report: dict) -> None:
    print(f"cluster run {report['run_id']}  k={report['k']}  silhouette={report['silhouette']:.3f}")
    print("silhouette by k: " + ", ".join(f"{k}={v:.3f}" for k, v in report["scores"].items()))
    for c in report["clusters"]:
        print()
        print(f"[{c['index']}] {c['name'] or '(名前なし)'}  — {c['size']} 記事")
        if c["description"]:
            print(f"    {c['description']}")
        if c["traits"]:
            print("    特徴: " + " / ".join(c["traits"]))
        print("    統計: " + ", ".join(f"{label} {z:+.1f}" for label, z in c["distinctive"]))
        print("    年: " + ", ".join(f"{y}:{n}" for y, n in c["years"].items()))
        for r in c["representatives"]:
            print(f"    - {r['date']} {r['title']}")


def cmd_cluster(args, conn) -> int:
    provider = None if args.no_name else _provider(args)
    report = cluster.run(
        conn,
        provider,
        k=args.k,
        min_chars=args.min_chars,
        use_traits=not args.stats_only,
        seed=args.seed,
    )
    _print(report) if args.json else _print_clusters(report)
    return 0


def cmd_clusters(args, conn) -> int:
    report = cluster.report(conn, args.run)
    _print(report) if args.json else _print_clusters(report)
    return 0


def cmd_status(args, conn) -> int:
    q = lambda sql, *p: conn.execute(sql, p).fetchall()  # noqa: E731
    status = {
        "db": str(_db_path(args)),
        "migrations": [r[0] for r in q("SELECT name FROM schema_migrations ORDER BY version")],
        "sources": [dict(r) for r in q("SELECT id, type, name, url FROM sources")],
        "articles": {
            f"{r[0] or 'unsplit'}/{r[1]}": r[2]
            for r in q(
                "SELECT split, status, COUNT(*) FROM source_articles GROUP BY 1, 2 ORDER BY 1, 2"
            )
        },
        "split_settings": split.get_setting(conn, "split"),
        "eval_datasets": [
            dict(r)
            for r in q(
                "SELECT d.id, d.model, COUNT(t.id) AS tasks, SUM(t.flagged) AS flagged"
                " FROM eval_datasets d LEFT JOIN eval_tasks t ON t.dataset_id = d.id GROUP BY d.id"
            )
        ],
        "generations": {
            f"{r[0]}/{r[1]}": r[2]
            for r in q("SELECT condition, model, COUNT(*) FROM generation_runs GROUP BY 1, 2")
        },
        "llm_usage": [
            dict(r)
            for r in q(
                "SELECT provider, model, purpose, COUNT(*) AS calls,"
                " SUM(input_tokens) AS input_tokens,"
                " SUM(output_tokens) AS output_tokens FROM llm_calls GROUP BY 1, 2, 3"
            )
        ],
        "recent_jobs": [
            dict(r)
            for r in q(
                "SELECT id, type, status, updated_at FROM learning_jobs ORDER BY updated_at DESC"
                " LIMIT 5"
            )
        ],
        "open_failures": q("SELECT COUNT(*) FROM job_failures")[0][0],
    }
    _print(status)
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="bw", description="Blog Writer — local CLI")
    p.add_argument("--db", help="SQLite path (default: $BW_DB or <repo>/datasets/bw.sqlite)")
    sub = p.add_subparsers(dest="command", required=True)

    def llm_opts(sp):
        sp.add_argument(
            "--provider",
            choices=["fake", "gemini", "anthropic", "replay", "record"],
            help="default: $BW_PROVIDER or fake",
        )
        sp.add_argument(
            "--model", help=f"default: $BW_MODEL or the provider default ({llm.DEFAULT_MODELS})"
        )
        sp.add_argument("--max-calls", type=int, help="stop after this many LLM calls")

    sp = sub.add_parser("import", help="import a Hatena Blog export (MT format)")
    sp.add_argument("file")
    sp.add_argument("--blog-url", help="e.g. https://example.hatenablog.com")
    sp.add_argument("--name")
    sp.add_argument(
        "--footer-pattern",
        action="append",
        default=[],
        help="regex marking a tail paragraph as footer (repeatable)",
    )
    sp.set_defaults(func=cmd_import)

    sp = sub.add_parser("split", help="assign train/validation/test (never moves articles)")
    sp.add_argument("--seed", type=int)
    sp.add_argument("--ratios", help="train,validation,test (default 0.9,0.05,0.05)")
    sp.add_argument("--threshold", type=float, help="near-duplicate similarity (default 0.7)")
    sp.set_defaults(func=cmd_split)

    sp = sub.add_parser("make-eval-tasks", help="build briefs from validation articles")
    llm_opts(sp)
    sp.add_argument("--limit", type=int)
    sp.add_argument(
        "--min-chars",
        type=int,
        default=evaluation.DEFAULT_MIN_CHARS,
        help="skip articles with less own text than this",
    )
    sp.add_argument("--leakage-threshold", type=float, default=evaluation.DEFAULT_LEAKAGE_THRESHOLD)
    sp.set_defaults(func=cmd_make_eval_tasks)

    sp = sub.add_parser("baseline", help="generate articles with a plain LLM")
    llm_opts(sp)
    sp.add_argument("--dataset")
    sp.add_argument("--include-flagged", action="store_true")
    sp.set_defaults(func=cmd_baseline)

    sp = sub.add_parser("evaluate", help="score generations against the originals")
    sp.add_argument("--dataset")
    sp.add_argument("--include-flagged", action="store_true")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_evaluate)

    sp = sub.add_parser("extract", help="style features of learning articles")
    llm_opts(sp)
    sp.add_argument("--llm", action="store_true", help="also read traits with the LLM")
    sp.add_argument("--min-chars", type=int, default=style.DEFAULT_MIN_CHARS)
    sp.set_defaults(func=cmd_extract)

    sp = sub.add_parser("cluster", help="cluster learning articles by style and name them")
    llm_opts(sp)
    sp.add_argument("--k", type=int, help="number of clusters (default: best silhouette)")
    sp.add_argument("--min-chars", type=int, default=style.DEFAULT_MIN_CHARS)
    sp.add_argument("--stats-only", action="store_true", help="ignore LLM traits")
    sp.add_argument("--no-name", action="store_true", help="skip naming with the LLM")
    sp.add_argument("--seed", type=int, default=20260101)
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_cluster)

    sp = sub.add_parser("clusters", help="show a cluster run (default: the latest)")
    sp.add_argument("--run")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_clusters)

    sp = sub.add_parser("status", help="show what the database holds")
    sp.set_defaults(func=cmd_status)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    conn = db.connect(_db_path(args))
    try:
        return args.func(args, conn)
    except (RuntimeError, ValueError, llm.LLMError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
