"""IDs, hashes and timestamps.

ADR 0001: imported entities (sources, articles) get deterministic IDs derived from their
natural key so that a fresh database reproduces the same IDs. Events and runs get ULIDs.
"""

from __future__ import annotations

import hashlib
import os
import time
from datetime import UTC, datetime

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def stable_id(prefix: str, *parts: str) -> str:
    """Deterministic ID from a natural key, e.g. stable_id('art', source_id, external_id)."""
    digest = hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()
    return f"{prefix}_{digest[:24]}"


def ulid(prefix: str) -> str:
    """Time-ordered unique ID for events and runs."""
    ms = int(time.time() * 1000)
    value = (ms << 80) | int.from_bytes(os.urandom(10), "big")
    chars = []
    for _ in range(26):
        chars.append(_CROCKFORD[value & 31])
        value >>= 5
    return f"{prefix}_{''.join(reversed(chars))}"


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")
