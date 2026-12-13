"""Run `bw cycle` every day on this Mac, with launchd (Phase 9, ADR 0019).

The job is a LaunchAgent of the signed-in user: it runs only while they are logged in, and a
run missed while the Mac slept happens when it wakes. It starts a login shell, interactive so
that the model's API key set in ~/.zshrc is there; no key or token is written to the plist.
The service token is read from its own file (see deploy.service_token). Output goes to
~/Library/Logs/blog-writer/cycle.log.
"""

from __future__ import annotations

import os
import plistlib
import shlex
import subprocess
from pathlib import Path

LABEL = "org.wagaya.blog-writer.cycle"


def plist_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / "Library" / "LaunchAgents" / f"{LABEL}.plist"


def log_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / "Library" / "Logs" / "blog-writer" / "cycle.log"


def plist(
    bw: Path,
    url: str,
    hour: int,
    minute: int,
    provider: str,
    learn_limit: int,
    workdir: Path,
    db: Path | None = None,
    home: Path | None = None,
    shell: str = "/bin/zsh",
) -> dict:
    if not (0 <= hour < 24 and 0 <= minute < 60):
        raise ValueError("the time must be HH:MM")
    cmd = [str(bw)] + (["--db", str(db)] if db else [])
    cmd += ["cycle", "--url", url, "--provider", provider, "--learn-limit", str(learn_limit)]
    log = log_path(home)
    return {
        "Label": LABEL,
        "ProgramArguments": [shell, "-lic", "exec " + shlex.join(cmd)],
        "WorkingDirectory": str(workdir),
        "StartCalendarInterval": {"Hour": hour, "Minute": minute},
        "StandardOutPath": str(log),
        "StandardErrorPath": str(log),
        "ProcessType": "Background",
        "LowPriorityIO": True,
    }


def _launchctl(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["launchctl", *args], capture_output=True, text=True, check=False)


def install(job: dict, home: Path | None = None, load: bool = True) -> Path:
    path = plist_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    log_path(home).parent.mkdir(parents=True, exist_ok=True)
    domain = f"gui/{os.getuid()}"
    if load:
        _launchctl("bootout", f"{domain}/{LABEL}")  # an earlier version, if any
    path.write_bytes(plistlib.dumps(job))
    if load:
        r = _launchctl("bootstrap", domain, str(path))
        if r.returncode != 0:
            raise RuntimeError(f"launchctl bootstrap failed: {r.stderr.strip() or r.returncode}")
    return path


def uninstall(home: Path | None = None, load: bool = True) -> bool:
    path = plist_path(home)
    if load:
        _launchctl("bootout", f"gui/{os.getuid()}/{LABEL}")
    if path.exists():
        path.unlink()
        return True
    return False


def describe(home: Path | None = None) -> dict:
    path = plist_path(home)
    if not path.exists():
        return {"installed": False}
    job = plistlib.loads(path.read_bytes())
    t = job.get("StartCalendarInterval", {})
    loaded = _launchctl("print", f"gui/{os.getuid()}/{LABEL}").returncode == 0
    return {
        "installed": True,
        "loaded": loaded,
        "at": f"{t.get('Hour', 0):02d}:{t.get('Minute', 0):02d}",
        "command": job["ProgramArguments"][-1],
        "log": job.get("StandardOutPath"),
    }
