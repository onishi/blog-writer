"""Fine-tuning data from the author's own articles (Phase 8, ADR 0022).

Each example is one train article: the brief made from it (`bw make-eval-tasks --source
train-sft`) as the request, the article itself as the answer. The request is exactly what
`run_baseline` sends (BASELINE_SYSTEM + `brief_prompt`), so a model tuned on it is asked the
same way at evaluation time and scored beside `plain_llm`.

What goes in:
- train articles only (`learning_articles`), at least `min_chars` of own text;
- not the train leave-one-out sample, nor any article with a train_loo task: those stay
  unseen, so the tuned model can be scored on them as well as on validation;
- the author's own text only (headings, paragraphs, lists). Quotes, code, embeds, tables,
  bare links and footers are left out: they are not the author's style, and a model would
  learn to copy them.
- no flagged brief (one that copies too much of the original).

The files follow the chat format that mlx-lm (`mlx_lm.lora`) and most trainers read:
`{"messages": [{"role": "system"|"user"|"assistant", "content": ...}]}` per line, in
`train.jsonl` and `valid.jsonl` (a fixed share of the examples, for the trainer's loss
only; it is no evaluation). `manifest.json` records where every example came from.
Everything is written under `models/`, which Git ignores: it is the author's real text.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path

from . import evaluation
from .corpus import learning_articles
from .ids import now, stable_id

SFT_VERSION = "sft-1"
DEFAULT_VALID_SHARE = 0.1
RENDERED_KINDS = ("heading", "paragraph", "list")


def held_back(conn: sqlite3.Connection) -> set[str]:
    """Train articles kept out of fine-tuning so the tuned model can be judged on them."""
    ids = {
        a["id"]
        for a in evaluation.loo_articles(
            conn, evaluation.DEFAULT_MIN_CHARS, evaluation.DEFAULT_LOO_LIMIT
        )
    }
    ids |= {
        r[0]
        for r in conn.execute(
            "SELECT t.article_id FROM eval_tasks t JOIN eval_datasets d ON d.id = t.dataset_id"
            " WHERE d.split = 'train_loo'"
        )
    }
    return ids


def sft_articles(
    conn: sqlite3.Connection, min_chars: int = evaluation.DEFAULT_MIN_CHARS
) -> list[sqlite3.Row]:
    keep_out = held_back(conn)
    return [
        a
        for a in learning_articles(conn)
        if len(a["normalized_body"]) >= min_chars and a["id"] not in keep_out
    ]


def to_markdown(segments: list[dict]) -> str:
    """The author's own text as Markdown, the form generation answers in."""
    md, prev = "", None
    for s in segments:
        kind, text = s["kind"], s["text"].strip()
        if kind not in RENDERED_KINDS or not text:
            continue
        if kind == "heading":
            block = "#" * max(2, min(int(s.get("level") or 2), 4)) + " " + text
        elif kind == "list":
            block = "- " + text.replace("\n", " ")
        else:
            block = text
        if md:  # list items run together; everything else is a block of its own
            md += "\n" if prev == kind == "list" else "\n\n"
        md += block
        prev = kind
    return md


def latest_sft_dataset(conn: sqlite3.Connection) -> str:
    row = conn.execute(
        "SELECT id FROM eval_datasets WHERE split = 'train_sft'"
        " ORDER BY created_at DESC, id LIMIT 1"
    ).fetchone()
    if row is None:
        raise RuntimeError("no fine-tuning briefs; run `bw make-eval-tasks --source train-sft`")
    return row[0]


def _is_valid(dataset_id: str, article_id: str, share: float) -> bool:
    h = int(stable_id("sftvalid", dataset_id, article_id).rsplit("_", 1)[-1][:8], 16)
    return h / 0xFFFFFFFF < share


def export(
    conn: sqlite3.Connection,
    out_dir: str | Path,
    dataset_id: str | None = None,
    valid_share: float = DEFAULT_VALID_SHARE,
) -> dict:
    dataset_id = dataset_id or latest_sft_dataset(conn)
    row = conn.execute("SELECT split FROM eval_datasets WHERE id = ?", (dataset_id,)).fetchone()
    if row is None or row["split"] != "train_sft":
        raise ValueError(f"{dataset_id} is not a fine-tuning brief set (split train_sft)")
    allowed = {a["id"] for a in sft_articles(conn, min_chars=0)}
    tasks = conn.execute(
        "SELECT t.*, a.segments, a.title FROM eval_tasks t"
        " JOIN source_articles a ON a.id = t.article_id"
        " WHERE t.dataset_id = ? ORDER BY t.article_id",
        (dataset_id,),
    ).fetchall()
    train, valid, sources, skipped = [], [], [], {"flagged": 0, "not_allowed": 0, "empty": 0}
    for t in tasks:
        if t["flagged"]:
            skipped["flagged"] += 1
            continue
        # an article may have left train, been excluded or joined the held-back sample since
        if t["article_id"] not in allowed:
            skipped["not_allowed"] += 1
            continue
        answer = to_markdown(json.loads(t["segments"]))
        if not answer:
            skipped["empty"] += 1
            continue
        brief = json.loads(t["brief"])
        example = {
            "messages": [
                {"role": "system", "content": evaluation.BASELINE_SYSTEM},
                {"role": "user", "content": evaluation.brief_prompt(brief)},
                {"role": "assistant", "content": answer},
            ]
        }
        is_valid = _is_valid(dataset_id, t["article_id"], valid_share)
        (valid if is_valid else train).append(example)
        sources.append(
            {
                "article_id": t["article_id"],
                "task_id": t["id"],
                "file": "valid" if is_valid else "train",
            }
        )
    if not train:
        raise RuntimeError("no fine-tuning example left; make briefs for more train articles")
    if not valid:  # trainers want a validation file; borrow one example rather than none
        valid.append(train[-1])
        sources[-1]["also_in"] = "valid"
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    files = {}
    for name, rows in (("train", train), ("valid", valid)):
        text = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
        (out / f"{name}.jsonl").write_text(text, encoding="utf-8")
        files[name] = {"examples": len(rows), "sha256": hashlib.sha256(text.encode()).hexdigest()}
    split_version = conn.execute(
        "SELECT split_version FROM eval_datasets WHERE id = ?", (dataset_id,)
    ).fetchone()[0]
    manifest = {
        "kind": "sft_data",
        "sft_version": SFT_VERSION,
        "dataset_id": dataset_id,
        "split_version": split_version,
        "prompt_versions": {
            "brief": evaluation.EVAL_TASK_PROMPT_VERSION,
            "request": evaluation.BASELINE_PROMPT_VERSION,
        },
        "format": "chat-messages-jsonl",
        "valid_share": valid_share,
        "files": files,
        "chars": sum(len(r["messages"][2]["content"]) for r in train),
        "skipped": skipped,
        "held_back": sorted(held_back(conn)),
        "examples": sources,
        "created_at": now(),
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return {
        "dir": str(out),
        "dataset_id": dataset_id,
        "train": len(train),
        "valid": len(valid),
        "chars": manifest["chars"],
        "skipped": skipped,
    }
