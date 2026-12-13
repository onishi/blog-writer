"""Phase 9: one unattended round of the feedback loop, its report, and the daily job."""

import plistlib
from pathlib import Path

import pytest
from test_feedback import Screen, Service, ev, payload

from bw import cycle, deploy, feedback, llm, schedule


class Both:
    """The sync API and the screen together, plus the run report; `fail` breaks one path."""

    def __init__(self, rows, fail=None):
        self.feed, self.screen, self.fail, self.reports = Service(rows), Screen([]), fail, []

    def call(self, method, path, body=None):
        if self.fail and path.startswith(self.fail):
            raise deploy.DeployError(f"{method} {path}: HTTP 500: boom")
        if path == "/sync/runs":
            self.reports.append(body)
            return {"ok": True}
        if path.startswith("/sync/feedback") or path == "/sync/ack":
            return self.feed.call(method, path, body)
        return self.screen.call(method, path, body)


def model():
    p = llm.FakeProvider()
    p.name = "stub"  # stands in for a real model: the round learns only with one
    return p


def modes():
    return [0, 1], ["2022-2026"], "2022-2026"


def test_a_round_pulls_learns_syncs_and_reports(conn):
    svc = Both([ev(1, "complete", p=payload()), ev(2, "complete", "dr_2", payload("dr_2"))])
    r = cycle.run(conn, svc, model(), modes, learn_limit=1)
    assert r["ok"] and r["reported"]
    assert r["steps"]["pull"]["added"] == 2
    assert r["steps"]["learn"]["read"] == 1 and r["steps"]["learn"]["waiting"] == 1
    assert r["steps"]["screen"]["pushed"] == len(svc.screen.pushed) > 0
    assert svc.reports == [{k: v for k, v in r.items() if k != "reported"}]
    # the next round reads the draft left waiting, and only that one
    r = cycle.run(conn, svc, model(), modes, learn_limit=1)
    assert r["steps"]["pull"]["added"] == 0
    assert (r["steps"]["learn"]["read"], r["steps"]["learn"]["waiting"]) == (1, 0)


def test_the_synthetic_model_never_learns(conn):
    svc = Both([ev(1, "complete", p=payload())])
    r = cycle.run(conn, svc, llm.FakeProvider(), modes)
    assert r["ok"] and "skipped" in r["steps"]["learn"]
    assert feedback.listing(conn, None) == []


def test_a_failing_step_is_reported_and_the_rest_still_run(conn):
    svc = Both([ev(1, "complete", p=payload())], fail="/sync/feedback")
    r = cycle.run(conn, svc, model(), modes)
    assert not r["ok"]
    assert r["steps"]["pull"] == {
        "ok": False,
        "error": "DeployError: GET /sync/feedback?after=0&limit=100: HTTP 500: boom",
    }
    assert r["steps"]["screen"]["ok"] and svc.reports[0]["ok"] is False


def test_a_report_that_fails_does_not_undo_the_round(conn):
    svc = Both([ev(1, "complete", p=payload())], fail="/sync/runs")
    r = cycle.run(conn, svc, model(), modes)
    assert r["ok"] and not r["reported"] and "HTTP 500" in r["report_error"]
    assert feedback.drafts_status(conn)["usable"] == 1


def test_the_daily_job_holds_no_secret_and_runs_in_the_repository(tmp_path):
    job = schedule.plist(
        bw=Path("/repo/learning/.venv/bin/bw"),
        url="https://blog.example",
        hour=5,
        minute=30,
        provider="gemini",
        learn_limit=10,
        workdir=Path("/repo"),
        db=Path("/repo/datasets/bw.sqlite"),
        home=tmp_path,
    )
    assert job["ProgramArguments"][:2] == ["/bin/zsh", "-lic"]
    assert job["ProgramArguments"][2] == (
        "exec /repo/learning/.venv/bin/bw --db /repo/datasets/bw.sqlite cycle"
        " --url https://blog.example --provider gemini --learn-limit 10"
    )
    assert job["WorkingDirectory"] == "/repo"
    assert "EnvironmentVariables" not in job
    path = schedule.install(job, home=tmp_path, load=False)
    assert plistlib.loads(path.read_bytes())["Label"] == schedule.LABEL
    assert schedule.uninstall(home=tmp_path, load=False) and not path.exists()
    with pytest.raises(ValueError):
        schedule.plist(Path("bw"), "https://x", 24, 0, "gemini", 1, Path("/"))


def test_the_token_file_must_be_private(tmp_path, monkeypatch):
    f = tmp_path / "token"
    f.write_text("secret\n")
    monkeypatch.delenv("BW_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("BW_SERVICE_TOKEN_FILE", str(f))
    f.chmod(0o644)
    with pytest.raises(deploy.DeployError, match="chmod 600"):
        deploy.service_token()
    f.chmod(0o600)
    assert deploy.service_token() == "secret"
    assert deploy.Service("https://x.example").headers["Authorization"] == "Bearer secret"
    monkeypatch.setenv("BW_SERVICE_TOKEN_FILE", str(tmp_path / "missing"))
    assert deploy.service_token() is None
