"""packages/writing-engine builds, from an exported artifact, the prompts Python builds."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bw import artifact, cluster, evaluation, generate, llm, profile, style
from bw.corpus import HeldOutAccessError

ROOT = Path(__file__).resolve().parents[2]
NODE = shutil.which("node")
CHECK = ROOT / "packages" / "writing-engine" / "check-cases.ts"


def _node_runs_typescript() -> bool:
    if NODE is None:
        return False
    out = subprocess.run(
        [NODE, "-e", "console.log(process.features.typescript)"], capture_output=True, text=True
    )
    return out.stdout.strip() in ("strip", "transform")


@pytest.fixture
def cases(loaded, tmp_path):
    provider = llm.FakeProvider()
    style.extract(loaded, provider, min_chars=100)
    cluster.run(loaded, provider, k=2, min_chars=100)
    profile.build(loaded, provider, min_chars=100)
    evaluation.make_eval_tasks(loaded, provider)
    evaluation.make_eval_tasks(loaded, provider, source="train-loo", min_chars=100)
    # an approved preference from proofreading (Phase 7) reaches both prompts
    loaded.execute(
        "INSERT INTO preferences (id, kind, text, status, created_at, updated_at)"
        " VALUES ('pref_1', 'verbosity', '回りくどい言い方を短くする', 'approved', '2026-12-11',"
        " '2026-12-11')"
    )
    loaded.commit()
    out = artifact.export(loaded, tmp_path / "models")
    ds = [r[0] for r in loaded.execute("SELECT id FROM eval_datasets ORDER BY created_at")]
    found = generate.prompt_cases(loaded, ds)
    path = tmp_path / "cases.json"
    path.write_text(json.dumps(found, ensure_ascii=False))
    return loaded, Path(out["path"]), path, found


def test_prompt_cases_cover_every_condition(cases):
    _, _, _, found = cases
    assert {c["condition"] for c in found} == {"rag_only", "profile_rag", "profile_rag_mode"}
    assert {c["kind"] for c in found} == {"eval", "write"}
    assert any(c.get("pinned") for c in found)
    assert all(c["references"] for c in found), "fixture articles too short to be referenced"
    with_profile = [c for c in found if c["condition"] != "rag_only"]
    assert with_profile and all("回りくどい言い方を短くする" in c["user"] for c in with_profile)


def test_prompt_cases_refuse_the_test_split(loaded):
    provider = llm.FakeProvider()
    style.extract(loaded, provider, min_chars=100)
    cluster.run(loaded, provider, k=2, min_chars=100)
    profile.build(loaded, provider, min_chars=100)
    ds = evaluation.make_eval_tasks(loaded, provider, source="test", allow_test=True).dataset_id
    with pytest.raises(HeldOutAccessError):
        generate.prompt_cases(loaded, [ds])


@pytest.mark.skipif(not _node_runs_typescript(), reason="needs Node with TypeScript type stripping")
def test_engine_builds_the_same_prompts(cases):
    _, path, case_file, found = cases
    run = subprocess.run(
        [NODE, str(CHECK), str(path), str(case_file)], capture_output=True, text=True
    )
    assert run.returncode == 0, run.stdout + run.stderr
    assert json.loads(run.stdout)["cases"] == len(found)
    # and it notices a difference
    bad = json.loads(case_file.read_text())
    bad[0]["user"] += "x"
    case_file.write_text(json.dumps(bad, ensure_ascii=False))
    run = subprocess.run(
        [NODE, str(CHECK), str(path), str(case_file)], capture_output=True, text=True
    )
    assert run.returncode == 1 and json.loads(run.stdout)["failed"] == 1


def test_fixture_artifacts_for_the_web_tests_still_verify():
    """apps/web tests use tests/fixtures/artifacts; after a contract change, run
    tests/fixtures/make_artifact_fixture.py again."""
    dirs = sorted((ROOT / "tests" / "fixtures" / "artifacts").iterdir())
    assert len(dirs) == 2
    for d in dirs:
        assert artifact.verify(d)["errors"] == [], d.name
