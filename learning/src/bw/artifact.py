"""Writing-model artifacts: export and verify (Phase 4, SPEC §7.3, ADR 0009).

`export` packages the active profile with what the writing service needs: the train
articles as a search corpus (with chunks and stable ids), their style features, example
articles per writing mode and the evaluation behind the profile. The artifact id is the
hash of the files and versions, so an id names one content: exporting an unchanged state
again gives the same id, and an existing directory or registry entry with that id and
other content is refused.

Held-out (validation / test) articles, excluded or unpublished articles and API keys are
never written; `export` checks the files for their ids, text and key values before it
publishes the directory.

`verify` needs nothing but the directory and packages/schema: schema version, every file's
hash and size, each record against its schema, and references (chunk -> article, rule
evidence -> article, cluster members -> article, chunk text = article text span).
packages/artifact-loader/verify.mjs does the same checks from Node.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
from pathlib import Path

from . import features, feedback, generate, jsonschema, profile
from .corpus import learning_articles
from .evaluation import era_of
from .ids import now, sha256, stable_id
from .normalize import NORMALIZER_VERSION

SCHEMA_VERSION = "artifact-2"
SUPPORTED = {"artifact-2"}
CHUNKER = "chunk-1"
CHUNK_MIN, CHUNK_MAX = 400, 800
INDEX_KIND = "bm25-char-bigram"

# file -> schema; .jsonl files are validated line by line
FILES = {
    "profiles/global.json": "profile-global",
    "profiles/title.json": "profile-scope",
    "profiles/structure.json": "profile-scope",
    "profiles/clusters.json": "profile-clusters",
    "features/articles.jsonl": "feature-article",
    "examples/positive.jsonl": "example",
    "examples/negative.jsonl": "example",
    "preferences.jsonl": "preference",
    "corpus/articles.jsonl": "corpus-article",
    "corpus/chunks.jsonl": "corpus-chunk",
    "evaluation.json": "evaluation",
}


class ArtifactError(ValueError):
    pass


def _schema(name: str, schema_dir: Path | None) -> dict:
    return jsonschema.load(f"artifact/{name}.schema.json", schema_dir)


def _dump(obj) -> bytes:
    return (json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=1) + "\n").encode()


def _dump_lines(rows: list[dict]) -> bytes:
    return "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in rows).encode()


def chunks(article_id: str, text: str) -> list[dict]:
    """Paragraph-aligned spans of CHUNK_MIN..CHUNK_MAX characters (a long paragraph is cut)."""
    out, pos = [], 0
    lines = text.split("\n")
    spans = []  # (start, end) of each non-empty line
    for line in lines:
        if line.strip():
            spans.append((pos, pos + len(line)))
        pos += len(line) + 1
    cur = None
    for s, e in spans:
        while e - s > CHUNK_MAX:  # cut a long paragraph
            if cur:
                out.append(cur)
                cur = None
            out.append((s, s + CHUNK_MAX))
            s += CHUNK_MAX
        if cur and e - cur[0] > CHUNK_MAX:
            out.append(cur)
            cur = None
        cur = (cur[0], e) if cur else (s, e)
        if cur[1] - cur[0] >= CHUNK_MIN:
            out.append(cur)
            cur = None
    if cur:
        out.append(cur)
    rows = []
    for i, (start, end) in enumerate(out):
        body = text[start:end]
        rows.append(
            {
                "id": stable_id("chk", article_id, CHUNKER, str(i), sha256(body)),
                "article_id": article_id,
                "index": i,
                "start": start,
                "end": end,
                "text": body,
                "chunker": CHUNKER,
            }
        )
    return rows


def _rule(r: dict) -> dict:
    keys = ("id", "layer", "scope", "era", "text", "source", "confidence", "evidence")
    return {k: r[k] for k in keys}


def _evaluation(conn: sqlite3.Connection, profile_id: str) -> dict:
    stats, judged = [], []
    for r in conn.execute(
        "SELECT e.*, d.split FROM evaluation_runs e JOIN eval_datasets d ON d.id = e.dataset_id"
        " ORDER BY e.created_at, e.rowid"
    ):
        config = json.loads(r["configuration"])
        if config.get("profile_id") != profile_id:
            continue
        metrics = json.loads(r["metrics"])
        if config.get("kind", "stats") == "stats":
            stats.append(
                {
                    "split": r["split"],
                    "tasks": len(json.loads(r["results"])),
                    "created_at": r["created_at"],
                    "distance": {c: m["overall"] for c, m in metrics.items()},
                }
            )
        else:
            s = metrics.get("summary", {})
            judged.append(
                {
                    "split": r["split"],
                    "kind": config["kind"],
                    "tasks": metrics.get("tasks", 0),
                    "created_at": r["created_at"],
                    "overall": {c: m.get("overall") for c, m in s.items()},
                    "first": {c: m["first"] for c, m in s.items()},
                }
            )
    comps = [
        {
            "id": r["id"],
            "candidate_id": r["candidate_id"],
            "baseline_id": r["baseline_id"],
            "verdict": r["verdict"],
            "created_at": r["created_at"],
            "win": json.loads(r["metrics"])["pooled"]["win"],
            "tasks": json.loads(r["metrics"])["pooled"]["tasks"],
        }
        for r in conn.execute(
            "SELECT * FROM profile_comparisons WHERE candidate_id = ? OR baseline_id = ?"
            " ORDER BY created_at, rowid",
            (profile_id, profile_id),
        )
    ]
    releases = [
        {"created_at": r["created_at"], "passed": json.loads(r["progress"]).get("passed")}
        for r in conn.execute(
            "SELECT * FROM learning_jobs WHERE type = 'release_check' ORDER BY created_at, rowid"
        )
        if json.loads(r["params"]).get("profile_id") == profile_id
    ]
    return {
        "schema_version": SCHEMA_VERSION,
        "profile_id": profile_id,
        "stats": stats,
        "judge": judged,
        "comparisons": comps,
        "release_checks": releases,
    }


def build_files(conn: sqlite3.Connection) -> tuple[dict[str, bytes], dict]:
    """The artifact's files (path -> bytes) and the manifest fields that are not hashes."""
    prof = profile.load(conn)
    if prof["status"] != "active":
        raise ArtifactError("no active profile; run `bw build-profile` or `bw promote`")
    pid = prof["id"]
    arts = list(learning_articles(conn))
    era_names = list(prof["eras"])
    cluster_of = {m: c["index"] for c in prof["clusters"] for m in c.get("member_ids", [])}
    rules = [_rule(r) for r in prof["rules"]]
    head = {"schema_version": SCHEMA_VERSION, "profile_id": pid}

    def scoped(layer: str, scope: str) -> list[dict]:
        return [r for r in rules if r["layer"] == layer and r["scope"] == scope]

    files = {
        "profiles/global.json": _dump(
            {
                **head,
                "current_era": prof["current_era"],
                "eras": prof["eras"],
                "era_changes": prof.get("era_changes", []),
                "rules": scoped("global", "body"),
            }
        ),
        "profiles/title.json": _dump(
            {
                **head,
                "scope": "title",
                "summary": prof.get("title"),
                "recent_titles": prof.get("recent_titles", []),
                "rules": scoped("global", "title"),
            }
        ),
        "profiles/structure.json": _dump(
            {
                **head,
                "scope": "structure",
                "summary": None,
                "recent_titles": [],
                "rules": scoped("global", "structure"),
            }
        ),
        "profiles/clusters.json": _dump(
            {
                **head,
                "cluster_run_id": prof["cluster_run_id"],
                "clusters": [
                    {
                        "index": c["index"],
                        "name": c["name"],
                        "description": c.get("description", ""),
                        "traits": c.get("traits", []),
                        "size": c.get("size", len(c.get("member_ids", []))),
                        "years": c.get("years", {}),
                        "member_ids": c.get("member_ids", []),
                        "representative_ids": c.get("representative_ids", []),
                        "stats": c.get("stats", {}),
                        "rules": scoped("cluster", f"cluster:{c['index']}"),
                        "mode_rules": [
                            {"text": r["text"], "evidence": r["evidence"]}
                            for r in profile.stat_rules(c.get("stats", {}))
                            if profile._mode_dependent(r)
                        ],
                    }
                    for c in prof["clusters"]
                ],
            }
        ),
        "features/articles.jsonl": _dump_lines(
            [
                {
                    "article_id": a["id"],
                    "feature_version": features.FEATURE_VERSION,
                    "metrics": features.extract(json.loads(a["segments"])),
                }
                for a in arts
            ]
        ),
        "examples/positive.jsonl": _dump_lines(
            [
                {
                    "article_id": rid,
                    "kind": "positive",
                    "cluster": c["index"],
                    "reason": f"representative of writing mode {c['index']}: {c['name']}",
                }
                for c in prof["clusters"]
                for rid in c.get("representative_ids", [])
            ]
        ),
        "examples/negative.jsonl": b"",  # filled from the author's corrections (Phase 7)
        "preferences.jsonl": _dump_lines(feedback.approved(conn)),  # approved preferences (Phase 7)
        "corpus/articles.jsonl": _dump_lines(
            [
                {
                    "id": a["id"],
                    "title": a["title"],
                    "url": a["url"],
                    "published_at": a["published_at"],
                    "era": era_of(era_names, a["published_at"]),
                    "cluster": cluster_of.get(a["id"]),
                    "tags": json.loads(a["tags"] or "[]"),
                    "text": a["normalized_body"],
                    "body_hash": a["body_hash"],
                }
                for a in arts
            ]
        ),
        "corpus/chunks.jsonl": _dump_lines(
            [c for a in arts for c in chunks(a["id"], a["normalized_body"])]
        ),
        "evaluation.json": _dump(_evaluation(conn, pid)),
    }
    split_version = conn.execute(
        "SELECT split_version FROM source_articles WHERE split_version IS NOT NULL LIMIT 1"
    ).fetchone()
    held_out = conn.execute(
        "SELECT COUNT(*) FROM source_articles WHERE id NOT IN (SELECT id FROM learning_articles)"
    ).fetchone()[0]
    meta = {
        "schema_version": SCHEMA_VERSION,
        "dataset": {
            "split_version": split_version[0] if split_version else "",
            "articles": len(arts),
            "held_out_excluded": held_out,
        },
        "profile": {
            "id": pid,
            "version": prof["version"],
            "cluster_run_id": prof["cluster_run_id"],
        },
        "versions": {
            "normalizer": NORMALIZER_VERSION,
            "features": features.FEATURE_VERSION,
            "profile_prompt": prof["params"].get("prompt_version"),
            "render": profile.RENDER_VERSION,
            "generate": generate.GENERATE_PROMPT_VERSION,
            "references": generate.REFERENCES_VERSION,
            "chunker": CHUNKER,
        },
        "models": {"profile": prof["params"].get("model")},
        "embedding": {"kind": "none", "model": None, "dimensions": None, "preprocessing": None},
        "index": {"kind": INDEX_KIND, "chunker": CHUNKER},
        "feedback": {"cursor": None},
    }
    return files, meta


def _file_entry(path: str, data: bytes) -> dict:
    """Hash, size and record count (lines of a .jsonl file; 1 for a .json file)."""
    return {
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "records": data.count(b"\n") if path.endswith(".jsonl") else 1,
    }


def artifact_id(meta: dict, file_entries: dict) -> str:
    """The id of a content: hashes and versions, not the time or the parent."""
    keyed = {
        k: meta[k]
        for k in (
            "schema_version",
            "dataset",
            "profile",
            "versions",
            "models",
            "embedding",
            "index",
            "feedback",
        )
    }
    keyed["files"] = {p: e["sha256"] for p, e in sorted(file_entries.items())}
    return "wm_" + sha256(json.dumps(keyed, sort_keys=True, ensure_ascii=False))[:24]


def _check_excluded(conn: sqlite3.Connection, files: dict[str, bytes]) -> None:
    """Refuse if a held-out article's id or text, or an API key, is in any file."""
    blob = b"\n".join(files.values()).decode()
    for r in conn.execute(
        "SELECT id, normalized_body FROM source_articles"
        " WHERE id NOT IN (SELECT id FROM learning_articles)"
    ):
        if r["id"] in blob:
            raise ArtifactError(f"held-out article {r['id']} is referenced in the artifact")
        body = r["normalized_body"].strip()
        if len(body) >= 60:
            mid = len(body) // 2
            if body[mid - 30 : mid + 30] in blob:
                raise ArtifactError(f"text of held-out article {r['id']} is in the artifact")
    for name, value in os.environ.items():
        if name.endswith(("_API_KEY", "_TOKEN", "_SECRET")) and len(value) >= 8 and value in blob:
            raise ArtifactError(f"the value of ${name} is in the artifact")


def export(conn: sqlite3.Connection, out_root: str | Path, schema_dir: Path | None = None) -> dict:
    files, meta = build_files(conn)
    _check_excluded(conn, files)
    entries = {p: _file_entry(p, files[p]) for p in FILES}
    aid = artifact_id(meta, entries)
    known = conn.execute("SELECT * FROM artifacts WHERE id = ?", (aid,)).fetchone()
    parent = conn.execute(
        "SELECT id FROM artifacts WHERE id != ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        (aid,),
    ).fetchone()
    files_hash = sha256(json.dumps({p: e["sha256"] for p, e in entries.items()}, sort_keys=True))
    out = Path(out_root) / aid
    if known and known["files_sha256"] != files_hash:
        raise ArtifactError(f"{aid} is registered with other content")
    if out.exists():
        existing = verify(out, schema_dir)
        if existing["errors"]:
            raise ArtifactError(f"{out} exists and does not verify: {existing['errors'][:3]}")
        on_disk = json.loads((out / "manifest.json").read_text(encoding="utf-8"))["files"]
        if {p: e["sha256"] for p, e in on_disk.items()} != {
            p: e["sha256"] for p, e in entries.items()
        }:
            raise ArtifactError(f"{out} exists with other content")
        if not known:
            _register(conn, aid, parent, meta, out, files_hash)
        return {"artifact_id": aid, "path": str(out), "created": False}
    manifest = {
        **meta,
        "artifact_id": aid,
        "parent_id": known["parent_id"] if known else (parent[0] if parent else None),
        "created_at": now(),
        "files": entries,
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f".{aid}-", dir=out.parent))
    try:
        for p, data in files.items():
            (tmp / p).parent.mkdir(parents=True, exist_ok=True)
            (tmp / p).write_bytes(data)
        (tmp / "manifest.json").write_bytes(_dump(manifest))
        check = verify(tmp, schema_dir, expect_id=aid)
        if check["errors"]:
            raise ArtifactError(f"the export does not verify: {check['errors'][:5]}")
        tmp.rename(out)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    _register(conn, aid, manifest["parent_id"], meta, out, files_hash)
    return {
        "artifact_id": aid,
        "path": str(out),
        "created": True,
        "parent_id": manifest["parent_id"],
    }


def _register(conn, aid, parent, meta, out, files_hash) -> None:
    parent_id = parent[0] if isinstance(parent, sqlite3.Row | tuple) else parent
    with conn:
        conn.execute(
            "INSERT OR IGNORE INTO artifacts (id, parent_id, profile_id, schema_version, path,"
            " files_sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (aid, parent_id, meta["profile"]["id"], SCHEMA_VERSION, str(out), files_hash, now()),
        )


# -- verify ----------------------------------------------------------------------


def _records(data: bytes, path: str) -> list:
    text = data.decode("utf-8")
    if path.endswith(".jsonl"):
        return [json.loads(line) for line in text.splitlines()]
    return [json.loads(text)]


def verify(path: str | Path, schema_dir: Path | None = None, expect_id: str | None = None) -> dict:
    """Check an artifact directory on its own. Returns {'artifact_id', 'errors'}."""
    root = Path(path)
    errs: list[str] = []
    try:
        manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return {"artifact_id": None, "errors": [f"manifest.json: {exc}"]}
    version = manifest.get("schema_version") if isinstance(manifest, dict) else None
    if version not in SUPPORTED:
        return {"artifact_id": None, "errors": [f"schema version {version!r} is not supported"]}
    errs += [
        f"manifest.json {e}" for e in jsonschema.errors(manifest, _schema("manifest", schema_dir))
    ]
    if errs:
        return {"artifact_id": manifest.get("artifact_id"), "errors": errs}
    aid = manifest["artifact_id"]
    if aid != artifact_id(manifest, manifest["files"]):
        errs.append("artifact id does not match the manifest's content")
    if expect_id and aid != expect_id:
        errs.append(f"artifact id {aid} != {expect_id}")
    if root.name != aid and not root.name.startswith(f".{aid}-"):
        errs.append(f"directory {root.name} is not named after the artifact {aid}")
    listed = set(manifest["files"])
    if listed != set(FILES):
        errs.append(f"files listed {sorted(listed ^ set(FILES))} differ from the contract")
    on_disk = {str(p.relative_to(root)) for p in root.rglob("*") if p.is_file()} - {"manifest.json"}
    if on_disk - listed:
        errs.append(f"files not in the manifest: {sorted(on_disk - listed)}")
    data: dict[str, list] = {}
    for p in sorted(listed & set(FILES)):
        entry = manifest["files"][p]
        try:
            raw = (root / p).read_bytes()
        except OSError:
            errs.append(f"{p}: missing")
            continue
        if len(raw) != entry["bytes"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
            errs.append(f"{p}: hash or size does not match the manifest")
            continue
        try:
            recs = _records(raw, p)
        except ValueError as exc:
            errs.append(f"{p}: not JSON ({exc})")
            continue
        if p.endswith(".jsonl") and len(recs) != entry["records"]:
            errs.append(f"{p}: {len(recs)} records, manifest says {entry['records']}")
        schema = _schema(FILES[p], schema_dir)
        for i, rec in enumerate(recs):
            for e in jsonschema.errors(rec, schema)[:5]:
                errs.append(f"{p}#{i} {e}")
        data[p] = recs
    if not errs:
        errs += _references(manifest, data)
    return {"artifact_id": aid, "errors": errs}


def _references(manifest: dict, data: dict[str, list]) -> list[str]:
    errs = []
    articles = {a["id"]: a for a in data["corpus/articles.jsonl"]}
    pid = manifest["profile"]["id"]
    for p in (
        "profiles/global.json",
        "profiles/title.json",
        "profiles/structure.json",
        "profiles/clusters.json",
        "evaluation.json",
    ):
        if data[p][0]["profile_id"] != pid:
            errs.append(f"{p}: profile {data[p][0]['profile_id']} is not the manifest's {pid}")
    seen = set()
    for c in data["corpus/chunks.jsonl"]:
        if c["id"] in seen:
            errs.append(f"chunk {c['id']}: duplicate id")
        seen.add(c["id"])
        if c["chunker"] != manifest["index"]["chunker"]:
            errs.append(
                f"chunk {c['id']}: chunker {c['chunker']} != index {manifest['index']['chunker']}"
            )
        art = articles.get(c["article_id"])
        if art is None:
            errs.append(f"chunk {c['id']}: no article {c['article_id']}")
        elif art["text"][c["start"] : c["end"]] != c["text"]:
            errs.append(f"chunk {c['id']}: text is not the article's span")
    for p in ("features/articles.jsonl", "examples/positive.jsonl", "examples/negative.jsonl"):
        for r in data[p]:
            if r["article_id"] not in articles:
                errs.append(f"{p}: no article {r['article_id']}")
    rules = [
        *data["profiles/global.json"][0]["rules"],
        *data["profiles/title.json"][0]["rules"],
        *data["profiles/structure.json"][0]["rules"],
    ]
    for c in data["profiles/clusters.json"][0]["clusters"]:
        rules += c["rules"]
        for m in [*c["member_ids"], *c["representative_ids"]]:
            if m not in articles:
                errs.append(f"cluster {c['index']}: no article {m}")
    for r in rules:
        if isinstance(r["evidence"], list):
            for e in r["evidence"]:
                if e["article_id"] and e["article_id"] not in articles:
                    errs.append(f"rule {r['id']}: evidence from unknown article {e['article_id']}")
    return errs
