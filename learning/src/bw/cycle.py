"""One unattended round of the feedback loop (Phase 9, ADR 0019), for a schedule to run.

1. pull: the feedback log since the saved cursor (`bw pull-feedback`).
2. learn: preference candidates from drafts not read yet (`bw learn-feedback`), at most
   `learn_limit` drafts a round. Skipped with the synthetic `fake` provider, which would
   invent candidates.
3. screen: the decisions made on the service's screen, then the candidates (`bw sync-preferences`).
4. report: what happened, to the service, so its dashboard can say when the local side last
   ran and whether it worked. Only counts and a short error go there, never article text.

A failing step does not stop the ones that do not depend on it: a failed pull still lets the
screen sync run with what is already here. Nothing is approved, exported or deployed: the
author still decides, and checks a new artifact before it is used (ADR 0017).
"""

from __future__ import annotations

from collections.abc import Callable

from . import feedback, llm
from .ids import now

ERROR_CHARS = 300


def _error(exc: Exception) -> str:
    return f"{type(exc).__name__}: {exc}"[:ERROR_CHARS]


def run(
    conn,
    service,
    provider: llm.Provider | None,
    modes_eras: Callable[[], tuple[list[int], list[str], str | None]],
    learn_limit: int = 10,
    report: bool = True,
) -> dict:
    started = now()
    steps: dict[str, dict] = {}

    def step(name: str, fn: Callable[[], dict]) -> None:
        try:
            steps[name] = {"ok": True, **fn()}
        except Exception as exc:  # noqa: BLE001 - one step failing is reported, not raised
            steps[name] = {"ok": False, "error": _error(exc)}

    def pull() -> dict:
        r = feedback.pull(conn, service)
        ack_error = r["ack"].get("error") if isinstance(r["ack"], dict) else None
        out = {"added": r["added"], "cursor": r["cursor"]}
        return {**out, "ack_error": ack_error} if ack_error else out

    def learn() -> dict:
        r = feedback.learn(conn, provider, limit=learn_limit)
        return {k: r[k] for k in ("read", "waiting", "created", "evidence", "forgotten")}

    def screen() -> dict:
        modes, eras, current = modes_eras()
        r = feedback.sync_screen(conn, service, modes, eras, current)
        return {"applied": r["applied"], "failed": len(r["failed"]), "pushed": r["pushed"]}

    step("pull", pull)
    if provider is None or provider.name == "fake":
        steps["learn"] = {"ok": True, "skipped": "no model provider (fake would invent candidates)"}
    else:
        step("learn", learn)
    step("screen", screen)

    pending = len(feedback.listing(conn, "pending"))
    result = {
        "started_at": started,
        "finished_at": now(),
        "ok": all(s["ok"] for s in steps.values()),
        "steps": steps,
        "pending_preferences": pending,
    }
    if report:
        try:
            service.call("POST", "/sync/runs", dict(result))
            result["reported"] = True
        except Exception as exc:  # noqa: BLE001 - the round itself is done; say it was not reported
            result["reported"] = False
            result["report_error"] = _error(exc)
    return result
