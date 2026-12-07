import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bw import artifact, cluster, jsonschema, llm, profile, style

ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")


@pytest.fixture
def ready(loaded):
    provider = llm.FakeProvider()
    style.extract(loaded, provider, min_chars=100)
    cluster.run(loaded, provider, k=2, min_chars=100)
    profile.build(loaded, provider, min_chars=100)
    return loaded


@pytest.fixture
def exported(ready, tmp_path):
    out = artifact.export(ready, tmp_path)
    return ready, Path(out["path"]), out


def _rewrite(path: Path, rel: str, edit) -> None:
    """Change a file and fix its hash in the manifest, so only the deeper checks can catch it."""
    f = path / rel
    if rel.endswith(".jsonl"):
        rows = [json.loads(line) for line in f.read_text().splitlines()]
        edit(rows)
        data = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows).encode()
    else:
        obj = json.loads(f.read_text())
        edit(obj)
        data = (json.dumps(obj, ensure_ascii=False) + "\n").encode()
    f.write_bytes(data)
    m = json.loads((path / "manifest.json").read_text())
    m["files"][rel] = {
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "records": data.count(b"\n"),
    }
    m["artifact_id"] = artifact.artifact_id(m, m["files"])
    (path / "manifest.json").write_text(json.dumps(m, ensure_ascii=False))
    path.rename(path.parent / m["artifact_id"])


def _moved(path: Path) -> Path:
    return next(p for p in path.parent.iterdir() if p.name.startswith("wm_"))


def test_export_verifies_and_is_content_addressed(exported, tmp_path):
    conn, path, out = exported
    assert out["created"] and path.name == out["artifact_id"]
    assert artifact.verify(path)["errors"] == []
    m = json.loads((path / "manifest.json").read_text())
    assert set(m["files"]) == set(artifact.FILES)
    assert m["dataset"]["held_out_excluded"] > 0 and m["parent_id"] is None
    # same state, same id, nothing rewritten
    again = artifact.export(conn, tmp_path)
    assert again["artifact_id"] == out["artifact_id"] and not again["created"]
    # a new profile makes a child artifact
    newer = profile.build(conn, None, min_chars=100)
    conn.execute("UPDATE style_profiles SET status = 'retired' WHERE status = 'active'")
    conn.execute("UPDATE style_profiles SET status = 'active' WHERE id = ?", (newer["id"],))
    child = artifact.export(conn, tmp_path)
    assert child["artifact_id"] != out["artifact_id"] and child["parent_id"] == out["artifact_id"]


def test_held_out_articles_are_not_exported(exported):
    conn, path, _ = exported
    blob = "".join(p.read_text() for p in path.rglob("*") if p.is_file())
    held = conn.execute(
        "SELECT id, normalized_body FROM source_articles"
        " WHERE id NOT IN (SELECT id FROM learning_articles)"
    ).fetchall()
    assert held
    for r in held:
        assert r["id"] not in blob
    train = {r[0] for r in conn.execute("SELECT id FROM learning_articles")}
    corpus = [
        json.loads(line) for line in (path / "corpus/articles.jsonl").read_text().splitlines()
    ]
    assert {a["id"] for a in corpus} == train


def test_export_refuses_held_out_text_and_keys(ready, tmp_path, monkeypatch):
    files, _ = artifact.build_files(ready)
    held = ready.execute(
        "SELECT normalized_body FROM source_articles WHERE split = 'validation'"
        " AND length(normalized_body) >= 60 LIMIT 1"
    ).fetchone()[0]
    with pytest.raises(artifact.ArtifactError, match="held-out"):
        artifact._check_excluded(ready, {**files, "x": held.encode()})
    monkeypatch.setenv("SOME_API_KEY", "secret-value-123")
    with pytest.raises(artifact.ArtifactError, match="SOME_API_KEY"):
        artifact._check_excluded(ready, {**files, "x": b"secret-value-123"})


def test_same_id_with_other_content_is_refused(exported, tmp_path):
    conn, path, out = exported
    conn.execute("UPDATE artifacts SET files_sha256 = 'other' WHERE id = ?", (out["artifact_id"],))
    with pytest.raises(artifact.ArtifactError, match="other content"):
        artifact.export(conn, tmp_path)


@pytest.mark.parametrize(
    "damage, message",
    [
        (lambda p: (p / "corpus/chunks.jsonl").write_text("broken"), "hash or size"),
        (lambda p: (p / "evaluation.json").unlink(), "missing"),
        (lambda p: (p / "extra.txt").write_text("x"), "not in the manifest"),
        (lambda p: (p / "manifest.json").write_text("{"), "manifest.json"),
    ],
)
def test_damaged_artifacts_are_refused(exported, damage, message):
    _, path, _ = exported
    damage(path)
    errs = artifact.verify(path)["errors"]
    assert errs and any(message in e for e in errs), errs


def test_tampered_manifest_and_incompatible_version(exported):
    _, path, _ = exported
    m = json.loads((path / "manifest.json").read_text())
    m["versions"]["generate"] = "generate-0"
    (path / "manifest.json").write_text(json.dumps(m))
    assert any(
        "does not match the manifest's content" in e for e in artifact.verify(path)["errors"]
    )
    m["schema_version"] = "artifact-1"
    (path / "manifest.json").write_text(json.dumps(m))
    assert "not supported" in artifact.verify(path)["errors"][0]


def test_missing_references_and_index_mismatch(exported):
    _, path, _ = exported
    _rewrite(path, "corpus/articles.jsonl", lambda rows: rows.pop(0))
    errs = artifact.verify(_moved(path))["errors"]
    assert any("no article" in e for e in errs)


def test_chunker_version_mismatch(exported):
    _, path, _ = exported

    def edit(rows):
        rows[0]["chunker"] = "chunk-0"

    _rewrite(path, "corpus/chunks.jsonl", edit)
    errs = artifact.verify(_moved(path))["errors"]
    assert any("chunker chunk-0 != index" in e for e in errs)


def test_schema_violation_is_reported(exported):
    _, path, _ = exported

    def edit(rows):
        rows[0]["cluster"] = "zero"

    _rewrite(path, "corpus/articles.jsonl", edit)
    errs = artifact.verify(_moved(path))["errors"]
    assert any("expected integer/null" in e for e in errs)


def test_chunks_cover_paragraphs_within_bounds():
    text = "\n".join(["あ" * 150] * 6 + ["い" * 1000, "う" * 20])
    rows = artifact.chunks("art_00", text)
    for r in rows:
        assert text[r["start"] : r["end"]] == r["text"]
        assert len(r["text"]) <= artifact.CHUNK_MAX
    assert artifact.chunks("art_00", text) == rows  # stable ids
    assert len({r["id"] for r in rows}) == len(rows)


def test_validator_rejects_unknown_keywords():
    with pytest.raises(ValueError, match="unsupported"):
        jsonschema.errors(1, {"oneOf": []})
    for name in artifact.FILES.values():
        jsonschema.errors({}, jsonschema.load(f"artifact/{name}.schema.json"))  # all supported


@pytest.mark.skipif(NODE is None, reason="node is not installed")
def test_node_loader_verifies_in_another_process(exported):
    _, path, out = exported
    verify = ROOT / "packages" / "artifact-loader" / "verify.mjs"
    ok = subprocess.run([NODE, str(verify), str(path)], capture_output=True, text=True)
    assert ok.returncode == 0, ok.stdout + ok.stderr
    report = json.loads(ok.stdout)
    assert report["ok"] and report["artifact_id"] == out["artifact_id"] and report["chunks"] > 0
    (path / "corpus/chunks.jsonl").write_text("broken")
    bad = subprocess.run([NODE, str(verify), str(path)], capture_output=True, text=True)
    assert bad.returncode == 1 and "hash or size" in bad.stdout
