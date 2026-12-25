"""`bw` command line.

Every command is safe to re-run: imports are idempotent, splits never move, and batch
commands skip work that is already done.
"""

from __future__ import annotations

import argparse
import json
import os
import plistlib
import sys
from pathlib import Path

from . import (
    artifact,
    blind,
    cluster,
    cycle,
    db,
    deploy,
    embedding,
    evaluation,
    experiment,
    feedback,
    generate,
    importer,
    judge,
    llm,
    profile,
    release,
    schedule,
    search,
    split,
    style,
    wxr_source,
)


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


def _embedder(args) -> embedding.Embedder | None:
    """The embedder for `--search hybrid` (None for BM25): fake with the fake provider."""
    if getattr(args, "search", "bm25") != "hybrid":
        return None
    name = getattr(args, "embedder", None)
    if name is None:
        # commands without --provider (search) call no model, so they default to gemini
        provider = (
            (getattr(args, "provider", None) or os.environ.get("BW_PROVIDER", "fake"))
            if hasattr(args, "provider")
            else "gemini"
        )
        name = "fake" if provider == "fake" else "gemini"
    return embedding.make_embedder(name)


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
    fmt = args.format
    if fmt == "auto":
        if Path(args.file).is_dir():
            fmt = "markdown"
        else:
            fmt = "wxr" if wxr_source.looks_like_wxr(args.file) else "hatena"
    if fmt != "markdown" and args.url_pattern:
        raise SystemExit("--url-pattern is for a Markdown folder; exports carry their own URLs")
    common = dict(blog_url=args.blog_url, name=args.name, footer_patterns=args.footer_pattern)
    if fmt == "markdown":
        result = importer.import_markdown(conn, args.file, url_pattern=args.url_pattern, **common)
    elif fmt == "wxr":
        result = importer.import_wxr(conn, args.file, **common)
    else:
        result = importer.import_hatena(conn, args.file, **common)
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
        source=args.source,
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
        condition=args.condition,
    )
    _print(result.as_dict())
    return 1 if result.failed else 0


def cmd_export_sft(args, conn) -> int:
    from . import sft

    out = Path(args.out) if args.out else None
    dataset_id = args.dataset or sft.latest_sft_dataset(conn)
    out = out or _repo_root() / "models" / "sft" / dataset_id
    _print(sft.export(conn, out, dataset_id=dataset_id, valid_share=args.valid_share))
    return 0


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
        f"{'condition':<14}{'n':>4}{'overall':>10}{'±se':>7}{'<plain':>8}{'endings':>10}"
        f"{'pronoun':>10}{'polite':>10}{'length':>10}{'leaks':>8}"
    )
    for cond, s in report["summary"].items():
        pron = "-" if s["pronouns_js"] is None else f"{s['pronouns_js']:.3f}"
        se = "-" if s.get("overall_se") is None else f"{s['overall_se']:.3f}"
        win = "-" if s.get("closer_than_plain") is None else f"{s['closer_than_plain']:.0%}"
        print(
            f"{cond:<14}{s['n']:>4}{s['overall']:>10.3f}{se:>7}{win:>8}{s['endings_js']:>10.3f}"
            f"{pron:>10}"
            f"{s['scalar']['polite_share']:>10.3f}{s['length']:>10.3f}"
            + ("" if s.get("leaked_terms") is None else f"{s['leaked_terms']:>8.1f}")
        )
    print("±se: standard error of overall; <plain: share of tasks closer than plain_llm")
    print("leaks: terms from reference articles found in the output but not in the brief")
    _print_eras(report["by_era"], "overall distance by era of the original")
    return 0


def _print_eras(by_era: dict, title: str, fmt=lambda v: f"{v:.3f}") -> None:
    if len(by_era) < 2:
        return
    conds = sorted({c for e in by_era.values() for c in e.get("overall", e.get("rank", {}))})
    print(f"\n{title}")
    print(f"{'era':<12}{'tasks':>6}" + "".join(f"{c[:16]:>18}" for c in conds))
    for era, e in by_era.items():
        vals = e.get("overall", e.get("rank", {}))
        print(
            f"{era:<12}{e['tasks']:>6}"
            + "".join(f"{fmt(vals[c]) if c in vals else '-':>18}" for c in conds)
        )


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


def _print_profile(prof: dict, verbose: bool) -> None:
    print(
        f"profile v{prof['version']} {prof['id']}  status={prof['status']}"
        f"  current era={prof['current_era']}  clusters={len(prof['clusters'])}"
    )
    print("eras: " + ", ".join(f"{k} ({v['n']} articles)" for k, v in prof["eras"].items()))
    groups: dict[str, list] = {}
    for r in prof["rules"]:
        era = r["era"] or "all"
        if r["layer"] == "global" and era != prof["current_era"] and not verbose:
            continue
        groups.setdefault(f"{r['layer']} / {r['scope']} / {era}", []).append(r)
    names = {f"cluster:{c['index']}": c["name"] for c in prof["clusters"]}
    for key, rules in groups.items():
        scope = key.split(" / ")[1]
        print(f"\n[{key}]" + (f" {names[scope]}" if scope in names else ""))
        for r in rules:
            mark = "" if r["source"] == "stats" else f" ({r['confidence']})"
            print(f"  - {r['text']}{mark}")
            if verbose and r["source"] == "llm":
                for e in r["evidence"]:
                    ok = "" if e["verified"] else " [本文に見つからない]"
                    print(f"      「{e['quote']}」{ok}")
    if prof["era_changes"]:
        print("\n[時期による変化]")
        for t in prof["era_changes"]:
            print(f"  - {t}")


def cmd_build_profile(args, conn) -> int:
    provider = None if args.stats_only else _provider(args)
    prof = profile.build(
        conn,
        provider,
        cluster_run_id=args.cluster_run,
        min_chars=args.min_chars,
        draft=args.draft,
    )
    _print(prof) if args.json else _print_profile(prof, args.verbose)
    return 0


def cmd_profile(args, conn) -> int:
    prof = profile.load(conn, args.id)
    _print(prof) if args.json else _print_profile(prof, args.verbose)
    return 0


def cmd_profiles(args, conn) -> int:
    h = profile.history(conn)
    if args.json:
        _print({**h, "comparisons": experiment.comparisons(conn)})
        return 0
    print("version  status   rules  id                              parent / note")
    for p in h["profiles"]:
        extra = p["params"].get("derived_from") and f"derived from {p['params']['derived_from']}"
        print(
            f"{p['version']:>7}  {p['status']:<7}  {p['rules']:>5}  {p['id']:<30}  "
            f"{extra or p['parent_id'] or ''}"
        )
    comps = experiment.comparisons(conn)
    if comps:
        print("\ncomparisons (candidate vs baseline):")
        for c in comps:
            m = c["metrics"]["pooled"]
            win = "-" if m["win"] is None else f"{m['win']:.0%}"
            print(
                f"  {c['created_at'][:16]}  {c['candidate_id']} vs {c['baseline_id']}:"
                f" {c['verdict']}  (judge prefers candidate {win}, tasks {m['tasks']})"
            )
    if h["events"]:
        print("\nstatus changes:")
        for e in h["events"]:
            print(
                f"  {e['created_at'][:16]}  {e['action']:<8} {e['profile_id']}"
                f"  {e['from_status'] or '-'} -> {e['to_status']}"
                + (f"  ({e['note']})" if e["note"] else "")
            )
    return 0


def cmd_derive_profile(args, conn) -> int:
    add = [
        {
            "text": text,
            "scope": args.scope,
            "layer": "cluster" if args.scope.startswith("cluster:") else "global",
        }
        for text in args.add
    ]
    prof = profile.derive(conn, args.source, drop=args.drop, add=add, note=args.note or "")
    print(
        json.dumps(
            {
                "id": prof["id"],
                "version": prof["version"],
                "status": prof["status"],
                "rules": len(prof["rules"]),
            },
            ensure_ascii=False,
        )
    )
    return 0


def _print_comparison(c: experiment.Comparison) -> None:
    print(f"comparison {c.id}: {c.candidate_id} (candidate) vs {c.baseline_id} (active)")
    print(
        "set               split       tasks  dist cand  dist base  closer  judge win"
        "  overall c/b  fabric. c/b"
    )

    def line(name, split, m):
        f = lambda v, p=3: "-" if v is None else f"{v:.{p}f}"  # noqa: E731
        win = "-" if m["win"] is None else f"{m['win']:.0%}"
        closer = "-" if m["closer_share"] is None else f"{m['closer_share']:.0%}"
        print(
            f"{name[:16]:<16}  {split:<10}  {m['tasks']:>5}  {f(m['distance']['candidate']):>9}"
            f"  {f(m['distance']['baseline']):>9}  {closer:>6}  {win:>9}"
            f"  {f(m['overall']['candidate'], 2)}/{f(m['overall']['baseline'], 2)}"
            f"    {f(m['fabricated']['candidate'], 2)}/{f(m['fabricated']['baseline'], 2)}"
        )

    for ds, m in c.metrics["datasets"].items():
        line(ds, m["split"], m)
    line("pooled", "", c.metrics["pooled"])
    if len(c.metrics.get("eras", {})) > 1:
        for era, m in c.metrics["eras"].items():
            line(f"era {era}", "", m)
    print(f"verdict: {c.verdict}")
    for r in c.reasons:
        print(f"  - {r}")
    if c.staged:
        print(f"{c.candidate_id} is staged; `bw promote {c.candidate_id}` makes it active")


def cmd_compare_profiles(args, conn) -> int:
    c = experiment.compare(
        conn,
        _provider(args),
        args.candidate,
        baseline_id=args.baseline,
        datasets=args.dataset or None,
        rounds=args.rounds,
        budget=args.budget,
        max_calls=args.max_calls,
    )
    _print(c.as_dict()) if args.json else _print_comparison(c)
    return 1 if c.failed else 0


def cmd_promote(args, conn) -> int:
    print(json.dumps(experiment.promote(conn, args.candidate), ensure_ascii=False))
    return 0


def cmd_rollback(args, conn) -> int:
    print(json.dumps(experiment.rollback(conn, note=args.note or ""), ensure_ascii=False))
    return 0


def cmd_release_check(args, conn) -> int:
    before = release.uses(conn)
    if before:
        print(f"note: the test split was read by {before} release checks before", file=sys.stderr)
    out = release.check(conn, _provider(args), rounds=args.rounds, max_calls=args.max_calls)
    if args.json:
        _print(out)
        return 0 if out["passed"] else 1
    print(
        f"release check  profile={out['profile_id']}  dataset={out['dataset_id']}"
        f"  tasks={out['tasks']}  calls={out['calls']}"
    )
    print(f"{'condition':<14}{'distance':>10}{'judge':>8}{'rank':>7}{'1st':>6}")
    for c in release.CONDITIONS:
        j = out["judge"].get(c, {})
        dist = out["stats"].get(c)
        f = lambda v, spec: "-" if v is None else format(v, spec)  # noqa: E731
        print(
            f"{c:<14}{f(dist, '.3f'):>10}{f(j.get('overall'), '.2f'):>8}"
            f"{f(j.get('rank'), '.2f'):>7}{f(j.get('first'), '.0%'):>6}"
        )
    print("PASS" if out["passed"] else "FAIL")
    for r in out["reasons"]:
        print(f"  - {r}")
    print(f"the test split has now been read by {out['uses']} release checks")
    return 0 if out["passed"] else 1


def cmd_eval_report(args, conn) -> int:
    items = release.history(conn)
    if args.dataset:
        items = [i for i in items if i.get("dataset_id") in (None, args.dataset)]
    if args.json:
        _print(items)
        return 0
    for i in items:
        head = f"{i['at'][:16]}  {i['kind']:<13}"
        if i["kind"] == "stats":
            vals = "  ".join(f"{c}={v:.3f}" for c, v in i["values"].items())
            print(f"{head} {i['split'] or ''} {i['dataset_id']}  profile={i['profile_id'] or '-'}")
            print(f"    distance: {vals}")
        elif i["kind"] in ("llm_judge", "human"):
            vals = "  ".join(
                f"{c}="
                + ("-" if v["overall"] is None else f"{v['overall']:.2f}")
                + f"/{v['first']:.0%}"
                for c, v in i["values"].items()
            )
            print(f"{head} {i['split'] or ''} {i['dataset_id']}  profile={i['profile_id'] or '-'}")
            print(f"    score/1st: {vals}")
        elif i["kind"] == "comparison":
            m = i["values"]
            win = "-" if m["win"] is None else f"{m['win']:.0%}"
            print(
                f"{head} {i['candidate_id']} vs {i['baseline_id']}: {i['verdict']}"
                f" (judge prefers candidate {win})"
            )
        else:
            print(
                f"{head} profile={i['profile_id']}: "
                f"{'PASS' if i['passed'] else 'FAIL' if i['passed'] is False else '?'}"
            )
    return 0


def cmd_export(args, conn) -> int:
    out = artifact.export(conn, args.out or _repo_root() / "models")
    print(json.dumps(out, ensure_ascii=False))
    return 0


def cmd_verify(args, conn) -> int:
    report = artifact.verify(args.path)
    ok = not report["errors"]
    print(json.dumps({**report, "ok": ok, "errors": report["errors"][:20]}, ensure_ascii=False))
    return 0 if ok else 1


def cmd_deploy(args, conn) -> int:
    path = args.path
    if path is None:
        row = conn.execute(
            "SELECT path FROM artifacts ORDER BY created_at DESC, rowid DESC"
        ).fetchone()
        if row is None:
            raise SystemExit("no exported artifact; run `bw export` first")
        path = row[0]
    rec = deploy.deploy(path, deploy.Service(args.url))
    already = " (already registered: nothing uploaded)" if rec.get("already") else ""
    print(f"{rec['id']}: {rec['status']} (profile {rec['profile_id']}){already}")
    if rec["status"] in ("staged", "retired"):
        print(f"to write with it: bw remote activate {rec['id']}")
    return 0


def cmd_remote(args, conn) -> int:
    svc = deploy.Service(args.url)
    if args.action == "list":
        for a in deploy.listing(svc):
            print(
                f"{a['status']:9}  {a['id']}  {a['profile_id'] or '-'}  {a['activated_at'] or ''}"
            )
        return 0
    if args.action == "activate":
        if not args.id:
            raise SystemExit("bw remote activate ID")
        rec = deploy.activate(svc, args.id, args.note)
    else:
        rec = deploy.rollback(svc, args.note)
    print(f"active: {rec['id']} (profile {rec['profile_id']})")
    return 0


def cmd_pull_feedback(args, conn) -> int:
    r = feedback.pull(conn, deploy.Service(args.url))
    st = feedback.drafts_status(conn)
    ack = (
        "acknowledged"
        if r["ack"] and "error" not in r["ack"]
        else f"not acknowledged ({r['ack'].get('error')})"
    )
    print(f"pulled {r['added']} new event(s) up to {r['cursor']}; {ack}")
    print(
        f"drafts: {st['usable']} usable for learning, {st['excluded']} excluded, {st['deleted']}"
        f" deleted"
    )
    if st["rated"]:
        print(f"本人らしさ: {st['rated']} rated, mean {st['rating_mean']} / 5")
    return 0


def cmd_sync_preferences(args, conn) -> int:
    names, eras, current = _modes_eras(conn)
    r = feedback.sync_screen(conn, deploy.Service(args.url), list(names), eras, current)
    print(f"applied {r['applied']} decision(s) from the screen; pushed {r['pushed']} candidate(s)")
    for f in r["failed"]:
        print(f"  not applied {f['id']}: {f['result']}")
    if r["applied"]:
        print("to use approved ones in writing: bw export, check it (see ADR 0017), then bw deploy")
    return 0


def cmd_learn_feedback(args, conn) -> int:
    r = feedback.learn(conn, _provider(args))
    print(
        f"{r['drafts']} draft(s) usable; {r['created']} new candidate(s), {r['evidence']} new"
        f" evidence pair(s); "
        f"forgot {r['forgotten']} changed or removed draft(s); dropped {r['dropped']}, disabled"
        f" {r['disabled']} without evidence"
    )
    pending = feedback.listing(conn, "pending")
    if pending:
        print(
            f"{len(pending)} pending: see `bw preferences`, then `bw preference approve ID`,"
            " or `bw sync-preferences` to decide on the service's screen"
        )
    return 0


def cmd_cycle(args, conn) -> int:
    svc = deploy.Service(args.url)
    provider = None if args.no_learn else _provider(args)

    def modes_eras():
        names, eras, current = _modes_eras(conn)
        return list(names), eras, current

    r = cycle.run(conn, svc, provider, modes_eras, learn_limit=args.learn_limit)
    print(f"{r['finished_at']} {'ok' if r['ok'] else 'FAILED'}")
    for name, s in r["steps"].items():
        detail = ", ".join(f"{k} {v}" for k, v in s.items() if k != "ok")
        print(f"  {name:6} {'ok' if s['ok'] else 'failed'}  {detail}")
    print(f"  pending preferences: {r['pending_preferences']}")
    if not r["reported"]:
        print(f"  not reported to the service: {r['report_error']}")
    return 0 if r["ok"] else 1


def cmd_schedule(args, conn) -> int:
    if args.action == "status":
        d = schedule.describe()
        if not d["installed"]:
            print("not scheduled (bw schedule install --url URL)")
            return 0
        print(f"daily at {d['at']}{'' if d['loaded'] else ' (installed, not loaded)'}")
        print(f"  {d['command']}")
        print(f"  log: {d['log']}")
        return 0
    if args.action == "uninstall":
        print("removed" if schedule.uninstall() else "was not scheduled")
        return 0
    url = args.url or os.environ.get("BW_SERVICE_URL")
    if not url:
        raise SystemExit("bw schedule install --url https://… (or set BW_SERVICE_URL)")
    deploy.Service(url)  # checks the URL
    if args.provider == "fake":
        raise SystemExit("a schedule needs a real model provider (--provider gemini)")
    hour, _, minute = args.at.partition(":")
    job = schedule.plist(
        bw=Path(sys.executable).parent / "bw",
        url=url,
        hour=int(hour),
        minute=int(minute or 0),
        provider=args.provider,
        learn_limit=args.learn_limit,
        workdir=_repo_root(),
        db=_db_path(args).resolve(),
    )
    if args.dry_run:
        sys.stdout.write(plistlib.dumps(job).decode())
        return 0
    path = schedule.install(job)
    print(f"scheduled daily at {int(hour):02d}:{int(minute or 0):02d}: {path}")
    print(f"log: {job['StandardOutPath']}; remove with bw schedule uninstall")
    return 0


def _modes_eras(conn) -> tuple[dict[int, str], list[str], str | None]:
    """The writing modes (index -> name), eras and current era of the active profile."""
    try:
        prof = profile.load(conn)
    except RuntimeError:
        return {}, [], None
    return (
        {c["index"]: c["name"] for c in prof["clusters"]},
        list(prof.get("eras") or {}),
        prof.get("current_era"),
    )


def _scope_label(p: dict, names: dict[int, str]) -> str:
    parts = []
    if p.get("mode") is not None:
        parts.append(f"モード「{names.get(p['mode'], p['mode'])}」")
    if p.get("era") is not None:
        parts.append(f"{p['era']} の記事")
    return "・".join(parts) if parts else "すべての記事"


def _pref_line(p: dict, names: dict[int, str] | None = None) -> str:
    kind = feedback.KIND_LABELS.get(p["kind"], p["kind"])
    origin = f"指示 {p['explicit'] or 0}" if p.get("explicit") else "推定"
    clash = f"  conflicts: {', '.join(p['conflicts'])}" if p["conflicts"] else ""
    scope = (
        ""
        if p.get("mode") is None and p.get("era") is None
        else f"  <{_scope_label(p, names or {})}>"
    )
    return (
        f"{p['status']:8}  {p['id']}  [{kind}] {p['text']}  ({p['drafts']} 記事, {origin})"
        f"{scope}{clash}"
    )


def cmd_preferences(args, conn) -> int:
    rows = feedback.listing(conn, None if args.all else args.status)
    if not rows:
        print(
            "no preferences"
            + ("" if args.all else f" with status {args.status} (--all for every one)")
        )
    names = _modes_eras(conn)[0]
    for p in rows:
        print(_pref_line(p, names))
    return 0


def cmd_preference(args, conn) -> int:
    if args.action == "show":
        p = feedback.get(conn, args.id)
        print(
            f"{p['id']}  {p['status']}  [{feedback.KIND_LABELS.get(p['kind'], p['kind'])}]"
            f" {p['text']}"
        )
        if p["note"]:
            print(f"note: {p['note']}")
        if p["conflicts"]:
            print(f"conflicts with: {', '.join(p['conflicts'])}")
        names, eras, current = _modes_eras(conn)
        print(f"applies to: {_scope_label(p, names)}")
        w = feedback.where(conn, p["id"], eras, current)
        if w["modes"]:
            modes = ", ".join(
                f"{'不明' if m is None else names.get(m, m)} {n}"
                for m, n in sorted(w["modes"].items(), key=lambda x: -x[1])
            )
            era_txt = ", ".join(f"{e} {n}" for e, n in sorted(w["eras"].items()))
            print(f"evidence written in: {modes}" + (f" / {era_txt}" if era_txt else ""))
            known = [m for m in w["modes"] if m is not None]
            if len(known) == 1 and None not in w["modes"] and p.get("mode") is None:
                print(
                    f"  all in one mode: to limit it, bw preference scope {p['id']}"
                    f" --mode {known[0]}"
                )
        print(f"evidence ({len(p['evidence'])}):")
        for e in p["evidence"]:
            print(f"- {e['draft_id']} ({'本人の指示' if e['origin'] == 'explicit' else '推定'})")
            if e["instruction"]:
                print(f"    指示: {e['instruction']}")
            print(f"    前: {e['before_text']}")
            print(f"    後: {e['after_text']}")
        print("history:")
        for h in p["history"]:
            print(
                f"- {h['created_at']} {h['action']} {h['after_text'] or ''} {
                    h['note'] or ''
                }".rstrip()
            )
        return 0
    if args.action == "scope":
        names, eras, _ = _modes_eras(conn)
        cur = feedback.get(conn, args.id)
        mode = (
            cur["mode"] if args.mode is None else (None if args.mode == "all" else int(args.mode))
        )
        era = cur["era"] if args.era is None else (None if args.era == "all" else args.era)
        p = feedback.set_scope(conn, args.id, mode, era, list(names), eras)
        print(f"{p['id']}: applies to {_scope_label(p, names)}  {p['text']}")
        if p["status"] == "approved":
            print("to use it in writing: bw export, check it (see ADR 0017), then bw deploy")
        return 0
    p = feedback.decide(conn, args.id, args.action, args.text, args.replace)
    print(f"{p['id']}: {p['status']}  {p['text']}")
    if args.action in ("approve", "enable", "disable", "edit"):
        print(
            "to use it in writing: bw export, check it (see ADR 0017), then bw deploy and bw remote"
            " activate"
        )
    return 0


def cmd_prompt_cases(args, conn) -> int:
    ds = args.dataset or experiment.default_datasets(conn)
    cases = generate.prompt_cases(conn, ds, _embedder(args))
    Path(args.out).write_text(json.dumps(cases, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{len(cases)} prompts from {', '.join(ds)} -> {args.out}")
    return 0


def cmd_import_runs(args, conn) -> int:
    text = Path(args.file).read_text(encoding="utf-8")
    lines = [json.loads(x) for x in text.splitlines() if x.strip()]
    _print(evaluation.import_runs(conn, lines))
    return 0


def cmd_compare_runs(args, conn) -> int:
    r = evaluation.compare_conditions(conn, args.a, args.b, args.dataset, args.margin)
    if args.json:
        _print(r)
        return 0
    print(f"evaluation {r['evaluation_id']}  dataset={r['dataset_id']}  tasks={r['tasks']}")
    for c in (args.a, args.b):
        print(f"  {c:<12} distance {r[c]['overall']:.3f}  leaks {r[c]['leaks']:.2f}")
    se = "" if r["diff_se"] is None else f" ± {r['diff_se']:.3f}"
    print(
        f"  {args.b} - {args.a}: {r['diff']:+.3f}{se}; {args.b} closer on {r['b_closer_share']:.0%}"
    )
    print("not worse: deploy it" if r["not_worse"] else "worse: do not deploy it")
    return 0 if r["not_worse"] else 1


def cmd_embed(args, conn) -> int:
    _print(embedding.embed_articles(conn, embedding.make_embedder(args.embedder)))
    return 0


def cmd_search(args, conn) -> int:
    emb = _embedder(args)
    vectors = embedding.article_vectors(conn, embedding.spec_of(emb)) if emb else None
    index = search.build_index(conn, vectors=vectors)
    qvec = embedding.query_vector(conn, emb, args.query) if emb else None
    for h in index.search(args.query, k=args.k, qvec=qvec):
        a = h.article
        print(f"{h.score:7.2f}  {(a['published_at'] or '')[:10]}  {a['title']}  ({a['id']})")
    return 0


def cmd_generate(args, conn) -> int:
    result = generate.run(
        conn,
        _provider(args),
        condition=args.condition,
        dataset_id=args.dataset,
        profile_id=args.profile,
        budget=args.budget,
        max_calls=args.max_calls,
        include_flagged=args.include_flagged,
        embedder=_embedder(args),
    )
    _print(result.as_dict())
    return 1 if result.failed else 0


def _pins(specs: list[str]) -> list[tuple[str, list[str]]]:
    """art_xxx or art_xxx:structure,mood"""
    out = []
    for spec in specs:
        art_id, _, aspects = spec.partition(":")
        out.append((art_id, [a for a in aspects.split(",") if a]))
    return out


def cmd_write(args, conn) -> int:
    if args.brief:
        brief = json.loads(Path(args.brief).read_text(encoding="utf-8"))
        brief = generate.make_brief(
            brief.get("theme", ""),
            brief.get("key_points", []),
            brief.get("purpose", ""),
            brief.get("audience", ""),
            int(brief.get("target_length", args.length)),
        )
    else:
        brief = generate.make_brief(
            args.theme or "", args.point, args.purpose, args.audience, args.length
        )
    w = generate.write(
        conn,
        _provider(args),
        brief,
        use_profile=not args.no_profile,
        mode=args.mode,
        pinned=_pins(args.pin),
        profile_id=args.profile,
        budget=args.budget,
        again=args.again,
        like=_pins([args.like])[0] if args.like else None,
        embedder=_embedder(args),
    )
    if args.out:
        Path(args.out).write_text(w.text + "\n", encoding="utf-8")
    else:
        print(w.text)
    refs = ", ".join(f"{r.role}:{r.article['title']}" for r in w.references)
    note = " (stored earlier; --again to write anew)" if w.cached else ""
    print(f"\n[{w.generation_id}{note}] references: {refs}", file=sys.stderr)
    return 0


def cmd_similar(args, conn) -> int:
    for s in cluster.similar(conn, args.article, k=args.k):
        a = s.article
        print(f"{s.distance:6.2f}  {(a['published_at'] or '')[:10]}  {a['title']}  ({a['id']})")
    return 0


def cmd_show(args, conn) -> int:
    t = generate.trace(conn, args.generation)
    if args.json:
        _print(t)
        return 0
    print(f"generation {t['id']}  {t['condition']}  {t['model']}  {t['prompt_version']}")
    print(f"created {t['created_at']}  target {t['target']['type']}:{t['target']['id']}")
    if "original" in t:
        print(f"original: {t['original']['title']}  ({t['original']['id']})")
    if t["brief"]:
        b = t["brief"]
        print(f"\nbrief: {b['theme']}")
        for p in b["key_points"]:
            print(f"  - {p}")
    print("\nreferences:")
    for r in t["references"]:
        how = f" [{', '.join(r['aspects'])}]" if r.get("aspects") else ""
        print(f"  {r['role']:<8} {r['title']}  ({r['id']}){how}")
    if "profile" in t:
        p = t["profile"]
        mode = "writer picks" if t["mode"] is None else f"cluster {t['mode']}"
        print(f"\nprofile {p['id']} v{p['version']} ({p['status']}), mode: {mode}")
        for r in p["rules"]:
            if r["source"] != "llm" and not args.verbose:
                continue
            print(f"  [{r['layer']}/{r['scope']}] {r['text']}")
            for e in r["evidence"]:
                print(f"      <- {e['title']}  ({e['id']})")
        if not args.verbose:
            print("  (statistical rules: --verbose)")
    for j in t["judgments"]:
        fab = f"  fabricated: {'; '.join(j['fabricated'])}" if j.get("fabricated") else ""
        score = f"  overall {j['overall']}" if "overall" in j else ""
        print(
            f"\n{j['model']} ({j['rubric_version']} round {j['round']}): rank {j['rank']}/"
            f"{j['of']}{score}{fab}"
        )
        if j.get("reason") or j.get("note"):
            print(f"  {j.get('reason') or j.get('note')}")
    if args.output:
        print("\n" + t["output"])
    return 0


def _print_judge(rep: dict) -> None:
    def num(s: dict, k: str, width: int) -> str:
        return f"{s[k]:>{width}.2f}" if k in s else f"{'-':>{width}}"

    print(
        f"judge  dataset={rep['dataset_id']}  tasks={rep['tasks']}"
        f"  judgments={rep['judgments']}  model={','.join(rep['models'])}"
    )
    print("scores 1-5 (higher = more like the author); rank 1 = most like the author")
    print(
        f"{'condition':<18}{'n':>4}{'overall':>9}{'endings':>9}{'phrasing':>9}"
        f"{'structure':>10}{'tone':>7}{'rank':>7}{'1st':>6}{'fabric.':>9}"
    )
    for c, s in rep["summary"].items():
        print(
            f"{c:<18}{s['n']:>4}{num(s, 'overall', 9)}{num(s, 'endings', 9)}"
            f"{num(s, 'phrasing', 9)}{num(s, 'structure', 10)}{num(s, 'tone', 7)}"
            f"{s['rank']:>7.2f}{s['first']:>6.0%}{s['fabricated']:>9.2f}"
        )
    print("\npreferred in the ranking (share of judgments):")
    for pair, share in rep["pairs"].items():
        print(f"  {pair}: {share:.0%}")
    if rep["first_place_agreement"] is not None:
        print(f"rounds agreeing on first place: {rep['first_place_agreement']:.0%}")
    _print_eras(
        rep.get("by_era", {}), "mean rank by era of the original (1 = best)", lambda v: f"{v:.2f}"
    )


def cmd_judge(args, conn) -> int:
    if not (args.report_only or args.human):
        result = judge.run(
            conn,
            _provider(args),
            dataset_id=args.dataset,
            conditions=args.conditions.split(",") if args.conditions else None,
            rounds=args.rounds,
            max_calls=args.max_calls,
            include_flagged=args.include_flagged,
        )
        print(json.dumps(result.as_dict(), ensure_ascii=False))
    rubric = blind.HUMAN_VERSION if args.human else judge.RUBRIC_VERSION
    rep = judge.report(conn, args.dataset, rubric_version=rubric)
    _print(rep) if args.json else _print_judge(rep)
    return 0


def cmd_blind_export(args, conn) -> int:
    page, n = blind.export(
        conn,
        dataset_id=args.dataset,
        conditions=args.conditions.split(",") if args.conditions else None,
        include_flagged=args.include_flagged,
    )
    dataset_id = args.dataset or evaluation.latest_dataset(conn)
    out = Path(args.out or _repo_root() / "evaluations" / f"blind-{dataset_id}.html")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(page, encoding="utf-8")
    print(json.dumps({"out": str(out), "tasks": n}, ensure_ascii=False))
    return 0


def cmd_blind_import(args, conn) -> int:
    answers = json.loads(Path(args.file).read_text(encoding="utf-8"))
    print(json.dumps(blind.import_answers(conn, answers), ensure_ascii=False))
    rep = judge.report(conn, answers["dataset_id"], rubric_version=blind.HUMAN_VERSION)
    _print(rep) if args.json else _print_judge(rep)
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

    def search_opts(sp):
        sp.add_argument(
            "--search",
            choices=["bm25", "hybrid"],
            default="bm25",
            help="how references are found: BM25, or mixed with embeddings (`bw embed` first)",
        )
        sp.add_argument(
            "--embedder",
            choices=["gemini", "fake"],
            help="for --search hybrid; default: fake with --provider fake, else gemini",
        )

    def llm_opts(sp):
        sp.add_argument(
            "--provider",
            choices=["fake", "gemini", "anthropic", "local", "replay", "record"],
            help="default: $BW_PROVIDER or fake",
        )
        sp.add_argument(
            "--model", help=f"default: $BW_MODEL or the provider default ({llm.DEFAULT_MODELS})"
        )
        sp.add_argument("--max-calls", type=int, help="stop after this many LLM calls")

    sp = sub.add_parser(
        "import",
        help="import a Hatena Blog export (MT format), a WordPress/note export (WXR)"
        " or a folder of Markdown files",
    )
    sp.add_argument("file", help="the export file, or a folder of .md files")
    sp.add_argument(
        "--format",
        choices=("auto", "hatena", "markdown", "wxr"),
        default="auto",
        help="auto: a folder is Markdown; a file is WXR if it says so, else a Hatena export",
    )
    sp.add_argument("--blog-url", help="e.g. https://example.hatenablog.com")
    sp.add_argument(
        "--url-pattern",
        help="Markdown: article URL, with {slug} or {path}, e.g. https://zenn.dev/me/articles/{slug}",
    )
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
    sp.add_argument(
        "--source",
        choices=evaluation.SOURCES,
        default="validation",
        help="train-loo: also make tasks from train articles, each left out of its own"
        f" generation (default --limit {evaluation.DEFAULT_LOO_LIMIT}); train-sft: briefs of the"
        " other train articles, for fine-tuning data (`bw export-sft`)",
    )
    sp.set_defaults(func=cmd_make_eval_tasks)

    sp = sub.add_parser("baseline", help="generate articles with a plain LLM")
    llm_opts(sp)
    sp.add_argument("--dataset")
    sp.add_argument("--include-flagged", action="store_true")
    sp.add_argument(
        "--condition",
        default="plain_llm",
        help="name the runs, e.g. local_base or local_sft for a local or fine-tuned model"
        " (scored beside plain_llm by `bw evaluate`)",
    )
    sp.set_defaults(func=cmd_baseline)

    sp = sub.add_parser(
        "export-sft",
        help="write fine-tuning data (brief -> the author's article) from train-sft briefs",
    )
    sp.add_argument("--dataset", help="default: the newest train-sft brief set")
    sp.add_argument("--out", help="default: <repo>/models/sft/<dataset>")
    sp.add_argument("--valid-share", type=float, default=0.1)
    sp.set_defaults(func=cmd_export_sft)

    sp = sub.add_parser("evaluate", help="score generations against the originals")
    sp.add_argument("--dataset")
    sp.add_argument("--include-flagged", action="store_true")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_evaluate)

    sp = sub.add_parser(
        "compare-runs", help="paired comparison of two conditions (e.g. staged vs staged_pref)"
    )
    sp.add_argument("a", help="the current one, e.g. staged")
    sp.add_argument("b", help="the candidate, e.g. staged_pref")
    sp.add_argument("--dataset")
    sp.add_argument("--margin", type=float, default=0.01)
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_compare_runs)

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

    sp = sub.add_parser("build-profile", help="build a style profile from learning articles")
    llm_opts(sp)
    sp.add_argument("--cluster-run", help="cluster run to use (default: the latest)")
    sp.add_argument("--min-chars", type=int, default=style.DEFAULT_MIN_CHARS)
    sp.add_argument("--stats-only", action="store_true", help="skip LLM-read rules")
    sp.add_argument(
        "--draft",
        action="store_true",
        help="keep it a draft even when no profile is active (later builds always are)",
    )
    sp.add_argument("--verbose", "-v", action="store_true", help="all eras and evidence")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_build_profile)

    sp = sub.add_parser("profile", help="show a style profile (default: the active one)")
    sp.add_argument("--id")
    sp.add_argument("--verbose", "-v", action="store_true", help="all eras and evidence")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_profile)

    sp = sub.add_parser("profiles", help="profile versions, comparisons and status changes")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_profiles)

    sp = sub.add_parser("derive-profile", help="a draft copy of a profile with rules changed")
    sp.add_argument("--source", help="profile to copy (default: the active one)")
    sp.add_argument("--drop", action="append", default=[], metavar="RULE", help="rule id")
    sp.add_argument("--add", action="append", default=[], metavar="TEXT", help="a new rule")
    sp.add_argument(
        "--scope", default="body", help="for --add: body, structure, title or cluster:N"
    )
    sp.add_argument("--note", help="why: kept in the status history")
    sp.set_defaults(func=cmd_derive_profile)

    sp = sub.add_parser(
        "compare-profiles", help="a draft vs the active profile on the eval sets; stages it"
    )
    llm_opts(sp)
    sp.add_argument("candidate", help="profile id")
    sp.add_argument("--baseline", help="default: the active profile")
    sp.add_argument(
        "--dataset", action="append", help="default: newest validation and train-loo sets"
    )
    sp.add_argument("--rounds", type=int, default=judge.DEFAULT_ROUNDS)
    sp.add_argument("--budget", type=int, default=generate.DEFAULT_BUDGET)
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_compare_profiles)

    sp = sub.add_parser("promote", help="make a staged profile active (refuses a worse one)")
    sp.add_argument("candidate")
    sp.set_defaults(func=cmd_promote)

    sp = sub.add_parser("rollback", help="restore the profile the active one replaced")
    sp.add_argument("--note")
    sp.set_defaults(func=cmd_rollback)

    sp = sub.add_parser(
        "release-check", help="final check of the active profile on the test split (logged)"
    )
    llm_opts(sp)
    sp.add_argument("--rounds", type=int, default=judge.DEFAULT_ROUNDS)
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_release_check)

    sp = sub.add_parser("eval-report", help="evaluations, comparisons and release checks over time")
    sp.add_argument("--dataset")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_eval_report)

    sp = sub.add_parser("export", help="write the active profile and corpus as an artifact")
    sp.add_argument("--out", help="parent directory (default: <repo>/models)")
    sp.set_defaults(func=cmd_export)

    sp = sub.add_parser("verify", help="check an exported artifact directory")
    sp.add_argument("path")
    sp.set_defaults(func=cmd_verify)

    sp = sub.add_parser("deploy", help="upload an artifact to the writing service (staged)")
    sp.add_argument("path", nargs="?", help="artifact directory (default: the newest export)")
    sp.add_argument("--url", help="service URL (default: BW_SERVICE_URL)")
    sp.set_defaults(func=cmd_deploy)

    sp = sub.add_parser("remote", help="artifacts on the writing service: list, activate, rollback")
    sp.add_argument("action", choices=["list", "activate", "rollback"])
    sp.add_argument("id", nargs="?")
    sp.add_argument("--note")
    sp.add_argument("--url", help="service URL (default: BW_SERVICE_URL)")
    sp.set_defaults(func=cmd_remote)

    sp = sub.add_parser(
        "pull-feedback", help="pull feedback of completed drafts from the writing service"
    )
    sp.add_argument("--url", help="service URL (default: BW_SERVICE_URL)")
    sp.set_defaults(func=cmd_pull_feedback)

    sp = sub.add_parser(
        "learn-feedback", help="read preference candidates from the pulled feedback"
    )
    llm_opts(sp)
    sp.set_defaults(func=cmd_learn_feedback)

    sp = sub.add_parser(
        "sync-preferences",
        help="apply the decisions made on the service's screen, then push the candidates there",
    )
    sp.add_argument("--url", help="the service (default: BW_SERVICE_URL)")
    sp.set_defaults(func=cmd_sync_preferences)

    sp = sub.add_parser(
        "cycle",
        help="one unattended round: pull feedback, learn candidates, sync the screen, report",
    )
    sp.add_argument("--url", help="the service (default: BW_SERVICE_URL)")
    sp.add_argument(
        "--learn-limit", type=int, default=10, help="drafts to learn from per round (default 10)"
    )
    sp.add_argument("--no-learn", action="store_true", help="only pull, sync and report")
    llm_opts(sp)
    sp.set_defaults(func=cmd_cycle)

    sp = sub.add_parser("schedule", help="run `bw cycle` daily on this Mac (launchd)")
    sp.add_argument("action", choices=["install", "uninstall", "status"])
    sp.add_argument("--url", help="the service (default: BW_SERVICE_URL)")
    sp.add_argument("--at", default="05:30", help="time of day, HH:MM (default 05:30)")
    sp.add_argument("--provider", default="gemini", choices=["gemini", "anthropic", "fake"])
    sp.add_argument("--learn-limit", type=int, default=10)
    sp.add_argument("--dry-run", action="store_true", help="print the job instead of installing")
    sp.set_defaults(func=cmd_schedule)

    sp = sub.add_parser("preferences", help="preference candidates learned from proofreading")
    sp.add_argument(
        "--status", default="pending", choices=["pending", "approved", "rejected", "disabled"]
    )
    sp.add_argument("--all", action="store_true")
    sp.set_defaults(func=cmd_preferences)

    sp = sub.add_parser(
        "preference", help="show, approve, reject, disable, enable or edit a preference"
    )
    sp.add_argument(
        "action", choices=["show", "approve", "reject", "disable", "enable", "edit", "scope"]
    )
    sp.add_argument("id")
    sp.add_argument("--mode", help="scope: the writing mode (cluster index) it is for, or 'all'")
    sp.add_argument("--era", help="scope: the era it is for ('2011-2019'), or 'all'")
    sp.add_argument("--text", help="the preference as you want it (approve, edit)")
    sp.add_argument(
        "--replace", action="store_true", help="approve: disable approved ones it conflicts with"
    )
    sp.set_defaults(func=cmd_preference)

    sp = sub.add_parser(
        "prompt-cases", help="write the prompts Python builds, to check packages/writing-engine"
    )
    sp.add_argument("--dataset", action="append", help="default: validation and train_loo")
    sp.add_argument("--out", required=True)
    search_opts(sp)
    sp.set_defaults(func=cmd_prompt_cases)

    sp = sub.add_parser(
        "import-runs",
        help="store eval generations made by packages/writing-engine/run-stages.ts (staged)",
    )
    sp.add_argument("file", help="the JSONL file run-stages.ts wrote")
    sp.set_defaults(func=cmd_import_runs)

    sp = sub.add_parser(
        "embed", help="embed the learning articles for semantic search (only new or changed ones)"
    )
    sp.add_argument("--embedder", choices=["gemini", "fake"], default="gemini")
    sp.set_defaults(func=cmd_embed)

    sp = sub.add_parser("search", help="search learning articles by theme")
    sp.add_argument("query")
    sp.add_argument("--k", type=int, default=10)
    search_opts(sp)
    sp.set_defaults(func=cmd_search)

    sp = sub.add_parser("similar", help="learning articles closest in style to one (not theme)")
    sp.add_argument("article", help="article id (see `bw search`)")
    sp.add_argument("--k", type=int, default=5)
    sp.set_defaults(func=cmd_similar)

    sp = sub.add_parser("generate", help="generate eval-task articles with references/profile")
    llm_opts(sp)
    sp.add_argument("--condition", choices=generate.CONDITIONS, default="profile_rag")
    sp.add_argument("--dataset")
    sp.add_argument("--profile", help="profile id (default: the active one)")
    search_opts(sp)
    sp.add_argument(
        "--budget", type=int, default=generate.DEFAULT_BUDGET, help="reference characters"
    )
    sp.add_argument("--include-flagged", action="store_true")
    sp.set_defaults(func=cmd_generate)

    sp = sub.add_parser("write", help="write an article for your brief in your style")
    llm_opts(sp)
    sp.add_argument("--theme", help="what the article is about")
    sp.add_argument("--point", action="append", default=[], help="a point to cover (repeat)")
    sp.add_argument("--purpose", default="")
    sp.add_argument("--audience", default="")
    sp.add_argument("--length", type=int, default=1500, help="target characters")
    sp.add_argument("--brief", help="JSON file with theme, key_points, purpose, audience, ...")
    sp.add_argument(
        "--pin",
        action="append",
        default=[],
        help="article id to use as a reference, optionally with aspects: "
        f"art_xxx:structure,mood ({', '.join(generate.ASPECTS)})",
    )
    sp.add_argument(
        "--like",
        help="pin this article and the 2 closest to it in style (art_xxx or art_xxx:aspects)",
    )
    sp.add_argument("--mode", type=int, help="style cluster to write in (see `bw profile`)")
    sp.add_argument("--no-profile", action="store_true", help="references only")
    sp.add_argument("--profile", help="profile id (default: the active one)")
    sp.add_argument(
        "--budget", type=int, default=generate.DEFAULT_BUDGET, help="reference characters"
    )
    sp.add_argument("--again", action="store_true", help="write anew even if stored")
    sp.add_argument("--out", help="write the article to this file (default: stdout)")
    search_opts(sp)
    sp.set_defaults(func=cmd_write)

    sp = sub.add_parser("show", help="trace a generation to its brief, profile and references")
    sp.add_argument("generation", help="generation id (gen_...)")
    sp.add_argument("--output", action="store_true", help="print the generated text too")
    sp.add_argument("--verbose", "-v", action="store_true", help="statistical rules too")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_show)

    sp = sub.add_parser("judge", help="LLM compares conditions blind, with a fixed rubric")
    llm_opts(sp)
    sp.add_argument("--dataset")
    sp.add_argument("--conditions", help="comma-separated (default: all with generations)")
    sp.add_argument("--rounds", type=int, default=judge.DEFAULT_ROUNDS, help="orders per task")
    sp.add_argument("--include-flagged", action="store_true")
    sp.add_argument("--report-only", action="store_true", help="summarize stored judgments")
    sp.add_argument(
        "--human", action="store_true", help="summarize the author's blind answers (no LLM calls)"
    )
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_judge)

    sp = sub.add_parser("blind-export", help="write an HTML page to compare conditions blind")
    sp.add_argument("--dataset")
    sp.add_argument("--conditions", help="comma-separated (default: all with generations)")
    sp.add_argument("--include-flagged", action="store_true")
    sp.add_argument("--out", help="default: <repo>/evaluations/blind-<dataset>.html")
    sp.set_defaults(func=cmd_blind_export)

    sp = sub.add_parser("blind-import", help="store answers saved from the blind page")
    sp.add_argument("file")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_blind_import)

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
