"""Near-duplicate grouping and the train / validation / test split.

ADR 0004. Rules:

1. Near-duplicates (estimated Jaccard of character 5-gram sets >= threshold) form a group,
   and a whole group always lands in one split.
2. A group's split is a pure function of (seed, group key), so it is reproducible.
3. Once an article has a split it never changes. New articles that join an existing group
   inherit that group's split; if they bridge groups with different splits, they take the
   most held-out one (test > validation > train) and the conflict is reported.
4. The first `split` run fixes seed and ratios in `settings`; later runs reuse them.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from collections import defaultdict
from dataclasses import dataclass, field

from .ids import now, sha256

SHINGLE = 5
BINS = 64
BANDS = 16
ROWS = BINS // BANDS
DEFAULT_THRESHOLD = 0.7
DEFAULT_RATIOS = (0.9, 0.05, 0.05)
SPLITS = ("train", "validation", "test")
_HELD_OUT_RANK = {"train": 0, "validation": 1, "test": 2}
_EMPTY = (1 << 64) - 1


def signature(text: str) -> tuple[int, ...]:
    """One-permutation MinHash: each shingle hashed once, min per bin."""
    text = re.sub(r"\s+", "", text)
    mins = [_EMPTY] * BINS
    if not text:
        return tuple(mins)
    shingles = {text[i : i + SHINGLE] for i in range(max(1, len(text) - SHINGLE + 1))}
    for sh in shingles:
        h = int.from_bytes(hashlib.blake2b(sh.encode("utf-8"), digest_size=8).digest(), "big")
        b = h % BINS
        if h < mins[b]:
            mins[b] = h
    return tuple(mins)


def similarity(a: tuple[int, ...], b: tuple[int, ...]) -> float:
    both = [(x, y) for x, y in zip(a, b, strict=True) if x != _EMPTY or y != _EMPTY]
    if not both:
        return 0.0
    return sum(1 for x, y in both if x == y) / len(both)


class _UnionFind:
    def __init__(self) -> None:
        self.parent: dict[str, str] = {}

    def find(self, x: str) -> str:
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: str, b: str) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            # keep the smaller ID as root so the group key is deterministic
            if rb < ra:
                ra, rb = rb, ra
            self.parent[rb] = ra


def group_near_duplicates(
    texts: dict[str, str], threshold: float = DEFAULT_THRESHOLD
) -> dict[str, str]:
    """Return article_id -> group key (the smallest article ID in the group)."""
    sigs = {aid: signature(t) for aid, t in texts.items()}
    buckets: dict[tuple, list[str]] = defaultdict(list)
    for aid, sig in sigs.items():
        if all(v == _EMPTY for v in sig):
            continue
        for band in range(BANDS):
            buckets[(band, sig[band * ROWS : (band + 1) * ROWS])].append(aid)
    uf = _UnionFind()
    checked: set[tuple[str, str]] = set()
    for members in buckets.values():
        if len(members) < 2:
            continue
        for i, a in enumerate(members):
            for b in members[i + 1 :]:
                pair = (a, b) if a < b else (b, a)
                if pair in checked:
                    continue
                checked.add(pair)
                if similarity(sigs[a], sigs[b]) >= threshold:
                    uf.union(a, b)
    return {aid: uf.find(aid) for aid in texts}


def bucket(seed: int, group_key: str, ratios: tuple[float, float, float]) -> str:
    x = int(sha256(f"{seed}:{group_key}")[:12], 16) / float(1 << 48)
    if x < ratios[0]:
        return "train"
    if x < ratios[0] + ratios[1]:
        return "validation"
    return "test"


@dataclass
class SplitResult:
    split_version: str
    assigned: int = 0
    already: int = 0
    counts: dict[str, int] = field(default_factory=dict)
    groups: int = 0
    conflicts: list[dict] = field(default_factory=list)

    def as_dict(self) -> dict:
        return self.__dict__


def get_setting(conn: sqlite3.Connection, key: str):
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else None


def set_setting(conn: sqlite3.Connection, key: str, value) -> None:
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        (key, json.dumps(value), now()),
    )


def assign_splits(
    conn: sqlite3.Connection,
    seed: int | None = None,
    ratios: tuple[float, float, float] | None = None,
    threshold: float | None = None,
) -> SplitResult:
    config = get_setting(conn, "split")
    if config is None:
        config = {
            "seed": 20260101 if seed is None else seed,
            "ratios": list(ratios or DEFAULT_RATIOS),
            "threshold": DEFAULT_THRESHOLD if threshold is None else threshold,
        }
        if abs(sum(config["ratios"]) - 1.0) > 1e-9:
            raise ValueError(f"ratios must sum to 1: {config['ratios']}")
        with conn:
            set_setting(conn, "split", config)
    else:
        requested = {
            "seed": seed,
            "ratios": list(ratios) if ratios else None,
            "threshold": threshold,
        }
        changed = {k: v for k, v in requested.items() if v is not None and v != config[k]}
        if changed:
            raise ValueError(
                f"split is already fixed as {config}; refusing to change {changed}. "
                "Existing assignments never change."
            )
    seed_v, ratios_v = config["seed"], tuple(config["ratios"])
    version = f"split-1:seed={seed_v}:ratios={'/'.join(str(r) for r in ratios_v)}"

    rows = conn.execute(
        "SELECT id, normalized_body, split FROM source_articles WHERE normalized_body IS NOT NULL"
    ).fetchall()
    groups = group_near_duplicates(
        {r["id"]: r["normalized_body"] for r in rows}, config["threshold"]
    )
    existing = {r["id"]: r["split"] for r in rows if r["split"]}
    members: dict[str, list[str]] = defaultdict(list)
    for aid, g in groups.items():
        members[g].append(aid)

    result = SplitResult(split_version=version, groups=len(members))
    with conn:
        for g, ids in members.items():
            known = {existing[a] for a in ids if a in existing}
            if len(known) > 1:
                result.conflicts.append({"group": g, "splits": sorted(known), "members": ids})
            target = (
                max(known, key=_HELD_OUT_RANK.__getitem__) if known else bucket(seed_v, g, ratios_v)
            )
            for aid in ids:
                if aid in existing:
                    result.already += 1
                    conn.execute(
                        "UPDATE source_articles SET near_dup_group = ? WHERE id = ?", (g, aid)
                    )
                else:
                    result.assigned += 1
                    conn.execute(
                        "UPDATE source_articles SET split = ?, split_version = ?,"
                        " near_dup_group = ? WHERE id = ?",
                        (target, version, g, aid),
                    )
    for name in SPLITS:
        result.counts[name] = conn.execute(
            "SELECT COUNT(*) FROM source_articles WHERE split = ?", (name,)
        ).fetchone()[0]
    return result
