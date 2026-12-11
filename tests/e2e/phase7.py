#!/usr/bin/env python3
"""Phase 7 end to end, against the writing service run locally (ROADMAP Phase 7, ADR 0017).

    cd apps/web && npm run migrate:local && npm run build
    printf 'AUTH_MODE=local\\nLLM_PROVIDER=fake\\n' > /tmp/fake.env
    npx wrangler dev --port 8787 --env-file /tmp/fake.env &
    learning/.venv/bin/python tests/e2e/phase7.py [--url http://localhost:8787]

It learns from the fixture blog into a temporary database (fake LLM), and checks:
  1. a learned artifact is deployed and activated; a draft is written in stages, partly
     revised by an instruction, approved and completed
  2. pull-feedback brings it in; pulling again adds nothing
  3. learn-feedback proposes the instruction as a preference; it is approved
  4. the next export carries it; deployed and activated, the service's prompts contain it
  5. a broken artifact is refused, and the service still writes with the current one
  6. rollback brings back the artifact without it; activating again restores it
  7. disabling the preference and exporting again drops it
  8. deleting the draft takes its evidence away on the next pull and learn
The draft is deleted at the end; the artifacts stay registered in the local service.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BW = ROOT / "learning" / ".venv" / "bin" / "bw"
FIXTURE = ROOT / "tests" / "fixtures" / "hatena-sample.txt"
INSTRUCTION = "段落の終わりは言い切りで締める"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:8787")
    args = ap.parse_args()
    tmp = Path(tempfile.mkdtemp(prefix="bw-e2e-"))
    db, models = tmp / "bw.sqlite", tmp / "models"
    env = {
        "BW_SERVICE_URL": args.url,
        "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    }

    def bw(*a: str, ok: bool = True) -> str:
        r = subprocess.run(
            [str(BW), "--db", str(db), *a],
            capture_output=True,
            text=True,
            env=env,
            cwd=ROOT,
        )
        if ok and r.returncode != 0:
            raise SystemExit(f"bw {' '.join(a)} failed:\n{r.stdout}{r.stderr}")
        return r.stdout + (r.stderr if not ok else "")

    def api(method: str, path: str, body=None):
        req = urllib.request.Request(
            f"{args.url}/api{path}",
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60) as res:  # noqa: S310 (local service)
            return json.loads(res.read())

    def prompt_has(text: str) -> bool:
        p = api("POST", "/prompt", {"theme": "近所の公園を歩いた"})
        return text in p["system"] + p["user"]

    def deploy_newest() -> str:
        out = json.loads(bw("export", "--out", str(models)).strip().splitlines()[-1])
        bw("deploy", out["path"])
        bw("remote", "activate", out["artifact_id"])
        return out["artifact_id"]

    def step(n: int, what: str) -> None:
        print(f"[{n}] {what}")

    draft = None
    try:
        bw("import", str(FIXTURE), "--blog-url", "https://sample.example.com")
        bw("split", "--ratios", "0.6,0.2,0.2")
        bw("extract", "--llm", "--min-chars", "100")
        bw("cluster", "--k", "2", "--min-chars", "100")
        bw("build-profile", "--min-chars", "100")
        first = deploy_newest()
        bw("pull-feedback")  # what the local service logged before this run
        step(1, f"artifact {first} active; writing a draft")
        draft = api(
            "POST",
            "/drafts",
            {"theme": "近所の公園を歩いた", "key_points": ["桜が咲いていた"]},
        )["id"]
        for kind in ("plan", "outline"):
            v = api("POST", f"/drafts/{draft}/{kind}/generate", {})["version_ids"][0]
            api("POST", f"/drafts/{draft}/versions/{v}/approve", {})
        body = api("POST", f"/drafts/{draft}/body/generate", {})["version_ids"][0]
        r = api(
            "POST",
            f"/drafts/{draft}/versions/{body}/revise",
            {"start": 0, "end": 1, "instruction": INSTRUCTION},
        )
        api("POST", f"/drafts/{draft}/versions/{r['version_id']}/approve", {})
        assert api("POST", f"/drafts/{draft}/complete", {})["stage"] == "done"

        step(2, "pull-feedback twice")
        assert "pulled 1 new event" in bw("pull-feedback")
        assert "pulled 0 new event" in bw("pull-feedback")

        step(3, "learn-feedback, approve the instruction")
        bw("learn-feedback")
        listed = bw("preferences")
        line = next((x for x in listed.splitlines() if INSTRUCTION in x), None)
        assert line, listed
        pid = line.split()[1]
        bw("preference", "approve", pid)

        step(4, "export with it, deploy, activate: the service's prompt has it")
        assert not prompt_has(INSTRUCTION)
        second = deploy_newest()
        assert second != first and prompt_has(INSTRUCTION)

        step(5, "a broken artifact is refused; writing goes on with the current one")
        broken = tmp / "broken"
        shutil.copytree(models / second, broken)
        (broken / "preferences.jsonl").write_text('{"id": "x"}\n')
        assert "error" in bw("deploy", str(broken), ok=False)
        assert prompt_has(INSTRUCTION)
        api("POST", f"/drafts/{draft}/plan/generate", {})

        step(6, "rollback drops it; activating again restores it")
        bw("remote", "rollback")
        assert not prompt_has(INSTRUCTION)
        bw("remote", "activate", second)
        assert prompt_has(INSTRUCTION)

        step(7, "disable, export: dropped")
        bw("preference", "disable", pid)
        deploy_newest()
        assert not prompt_has(INSTRUCTION)

        step(8, "delete the draft: its evidence goes on the next pull and learn")
        api("DELETE", f"/drafts/{draft}")
        draft = None
        bw("pull-feedback")
        out = bw("learn-feedback")
        assert "forgot 1" in out, out
        assert "evidence (0)" in bw("preference", "show", pid)
        print("ok: phase 7 end to end")
        return 0
    finally:
        if draft:
            api("DELETE", f"/drafts/{draft}")
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
