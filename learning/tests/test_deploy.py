"""bw deploy / remote against a stub of the writing service's API."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from bw import artifact, cluster, deploy, llm, profile, style


class Stub(BaseHTTPRequestHandler):
    calls: list = []
    fail_register = False
    known = False  # GET /artifacts/:id finds it (registered before)

    def _reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(data)

    def do_PUT(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        Stub.calls.append(("PUT", self.path, len(body), dict(self.headers)))
        self._reply(200, {"stored": True})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        Stub.calls.append(("POST", self.path, body, dict(self.headers)))
        if self.path.endswith("/register"):
            if Stub.fail_register:
                return self._reply(422, {"error": "does not verify", "details": ["x: bad"]})
            aid = self.path.split("/")[3]
            return self._reply(200, {"id": aid, "status": "staged", "profile_id": "prof_x"})
        return self._reply(200, {"id": "wm_a", "status": "active", "profile_id": "prof_x"})

    def do_GET(self):
        if Stub.known:
            aid = self.path.split("/")[3]
            return self._reply(200, {"id": aid, "status": "retired", "profile_id": "prof_x"})
        return self._reply(404, {"error": "not found"})

    def log_message(self, *a):
        pass


@pytest.fixture
def server():
    Stub.calls, Stub.fail_register, Stub.known = [], False, False
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


@pytest.fixture
def exported(loaded, tmp_path):
    provider = llm.FakeProvider()
    style.extract(loaded, provider, min_chars=100)
    cluster.run(loaded, provider, k=2, min_chars=100)
    profile.build(loaded, provider, min_chars=100)
    return Path(artifact.export(loaded, tmp_path)["path"])


def test_deploy_uploads_every_file_then_registers(server, exported, monkeypatch):
    monkeypatch.setenv("BW_SERVICE_TOKEN", "token-1")
    rec = deploy.deploy(exported, deploy.Service(server))
    assert rec["status"] == "staged" and rec["id"] == exported.name
    puts = [c for c in Stub.calls if c[0] == "PUT"]
    assert len(puts) == len(artifact.FILES) + 1
    assert puts[-1][1].endswith("/manifest.json"), (
        "manifest last: files first, then what they add up to"
    )
    assert Stub.calls[-1][1] == f"/api/artifacts/{exported.name}/register"
    assert all(c[3]["Authorization"] == "Bearer token-1" for c in Stub.calls)


def test_deploy_skips_an_artifact_registered_before(server, exported):
    # disabling a preference again exports the same content, so the same id
    Stub.known = True
    rec = deploy.deploy(exported, deploy.Service(server))
    assert rec == {
        "id": exported.name,
        "status": "retired",
        "profile_id": "prof_x",
        "already": True,
    }
    assert Stub.calls == []  # nothing uploaded or registered


def test_deploy_refuses_an_artifact_that_does_not_verify_here(server, exported):
    (exported / "corpus" / "chunks.jsonl").write_text("broken")
    with pytest.raises(deploy.DeployError, match="does not verify here"):
        deploy.deploy(exported, deploy.Service(server))
    assert Stub.calls == []


def test_service_errors_are_reported(server, exported):
    Stub.fail_register = True
    with pytest.raises(deploy.DeployError, match="HTTP 422: does not verify\n  x: bad"):
        deploy.deploy(exported, deploy.Service(server))


def test_activate_and_rollback(server):
    svc = deploy.Service(server)
    assert deploy.activate(svc, "wm_a", "go")["status"] == "active"
    deploy.rollback(svc)
    assert [c[1] for c in Stub.calls] == ["/api/artifacts/wm_a/activate", "/api/artifacts/rollback"]
    assert Stub.calls[0][2] == {"note": "go"}


def test_plain_http_only_for_localhost(monkeypatch):
    monkeypatch.delenv("BW_SERVICE_URL", raising=False)
    with pytest.raises(deploy.DeployError, match="https"):
        deploy.Service("http://writer.example.com")
    with pytest.raises(deploy.DeployError, match="no service URL"):
        deploy.Service()
    assert deploy.Service("https://writer.example.com/").url == "https://writer.example.com"
