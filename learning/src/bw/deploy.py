"""Send an exported artifact to the writing service, and switch its active version (Phase 5-B).

`deploy` verifies the artifact here, uploads its files, and asks the service to register it;
the service verifies it again and keeps it staged. Making it the version used for writing is
a separate, explicit step (`activate`), as is going back (`rollback`). ADR 0011.

People sign in to the service with Wagaya ID; this command-line client sends the service's
token instead (`Authorization: Bearer`), read from BW_SERVICE_TOKEN (never written to files
or printed). ADR 0014. Plain http is accepted only for localhost (wrangler dev).
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from . import artifact

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
TIMEOUT_S = 120


class DeployError(RuntimeError):
    pass


class Service:
    def __init__(self, url: str | None = None) -> None:
        url = (url or os.environ.get("BW_SERVICE_URL") or "").rstrip("/")
        if not url:
            raise DeployError("no service URL: pass --url or set BW_SERVICE_URL")
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != "https" and not (
            parsed.scheme == "http" and parsed.hostname in LOCAL_HOSTS
        ):
            raise DeployError("the service URL must be https (http only for localhost)")
        self.url = url
        self.headers = {"User-Agent": "blog-writer-cli"}
        token = os.environ.get("BW_SERVICE_TOKEN")
        if token:
            self.headers["Authorization"] = f"Bearer {token}"

    def call(self, method: str, path: str, body: bytes | dict | None = None) -> dict:
        data = json.dumps(body).encode() if isinstance(body, dict) else body
        headers = dict(self.headers)
        if isinstance(body, dict):
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"{self.url}/api{path}", data=data, method=method, headers=headers
        )
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as res:  # noqa: S310 (scheme checked)
                return json.loads(res.read() or b"{}")
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                detail = json.loads(raw)
            except ValueError:
                # Access answers a missing login with its sign-in page, not JSON
                detail = {"error": "not JSON (is the Access service token set?)"}
            msg = detail.get("error", "")
            for d in detail.get("details", [])[:10]:
                msg += f"\n  {d}"
            raise DeployError(f"{method} {path}: HTTP {e.code}: {msg}") from None
        except urllib.error.URLError as e:
            raise DeployError(f"cannot reach {self.url}: {e.reason}") from None


def deploy(path: str | Path, service: Service) -> dict:
    """Upload an artifact directory and register it. Returns the service's record (staged)."""
    root = Path(path)
    report = artifact.verify(root)
    if report["errors"]:
        raise DeployError("the artifact does not verify here: " + "; ".join(report["errors"][:5]))
    aid = report["artifact_id"]
    # the same content was registered before (e.g. a preference disabled again): ids are content
    # hashes and registered artifacts do not change, so there is nothing to upload
    try:
        known = service.call("GET", f"/artifacts/{aid}")
    except DeployError:
        known = None
    if known and known.get("status") in ("staged", "active", "retired"):
        return {**known, "already": True}
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    for rel in [*sorted(manifest["files"]), "manifest.json"]:
        service.call(
            "PUT", f"/artifacts/{aid}/files/{urllib.parse.quote(rel)}", (root / rel).read_bytes()
        )
    return service.call("POST", f"/artifacts/{aid}/register")


def activate(service: Service, artifact_id: str, note: str | None = None) -> dict:
    return service.call("POST", f"/artifacts/{artifact_id}/activate", {"note": note})


def rollback(service: Service, note: str | None = None) -> dict:
    return service.call("POST", "/artifacts/rollback", {"note": note})


def listing(service: Service) -> list[dict]:
    return service.call("GET", "/artifacts")["artifacts"]
