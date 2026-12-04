"""Statistical style features (minimal version for Phase 0 evaluation).

Phase 1 extends this into the full extractor. Features use only the author's own segments
(see normalize.OWN_KINDS), so quotes, code and footers never count.
"""

from __future__ import annotations

import math
import re
import statistics
from collections import Counter

from .normalize import OWN_KINDS

FEATURE_VERSION = "feat-1"

_SENT_SPLIT = re.compile(r"(?<=[。．！？!?])|\n")
_TRAILING = "」』）)】〕\"'”’…ー〜~ 　"

# Sentence-ending classes, checked in order (longest / most specific first).
ENDING_CLASSES: list[tuple[str, tuple[str, ...]]] = [
    ("polite_past", ("ました", "でした")),
    ("polite_neg", ("ません", "ませんでした")),
    ("polite_guess", ("でしょう", "ましょう")),
    ("polite", ("ます", "です")),
    ("dearu", ("である", "であった", "ではない")),
    ("da", ("だ", "だった", "だろう")),
    ("question", ("か", "かな", "かね")),
    ("ne", ("ね", "よね")),
    ("yo", ("よ",)),
    ("na", ("な",)),
    ("neg", ("ない", "なかった")),
    ("past", ("た",)),
    ("laugh", ("笑", "w", "ｗ")),
]
ENDING_NAMES = [name for name, _ in ENDING_CLASSES] + ["other"]
_POLITE = {"polite_past", "polite_neg", "polite_guess", "polite"}
_PLAIN = {"dearu", "da", "past", "neg"}

# First-person pronouns. 私 also matches 私立 etc.; good enough for a style signal.
PRONOUNS = {
    "boku": re.compile(r"僕|ぼく|ボク"),
    "watashi": re.compile(r"私(?!立|鉄|服|物|有|的)|わたし|わたくし"),
    "ore": re.compile(r"俺|おれ|オレ"),
}

SCALAR_METRICS = [
    "sent_len_mean",
    "sent_len_median",
    "sent_len_p90",
    "para_len_mean",
    "sents_per_para",
    "comma_per_sent",
    "exclaim_rate",
    "question_rate",
    "ellipsis_rate",
    "paren_rate",
    "kanji_ratio",
    "hiragana_ratio",
    "katakana_ratio",
    "ascii_ratio",
    "heading_per_1k",
    "list_ratio",
    "polite_share",
    "first_person_per_1k",
]


def sentences(text: str) -> list[str]:
    return [s.strip() for s in _SENT_SPLIT.split(text) if s and s.strip()]


def ending_class(sentence: str) -> str:
    s = sentence.rstrip("。．！？!?" + _TRAILING)
    for name, suffixes in ENDING_CLASSES:
        if s.endswith(suffixes):
            return name
    return "other"


def _ratio(text: str, pattern: str) -> float:
    if not text:
        return 0.0
    return len(re.findall(pattern, text)) / len(text)


def extract(segments: list[dict]) -> dict:
    own = [s for s in segments if s["kind"] in OWN_KINDS]
    paras = [s["text"] for s in own if s["kind"] in ("paragraph", "list", "footnote")]
    body = "".join(s["text"] for s in own)
    sents = [s for p in paras for s in sentences(p)]
    lens = sorted(len(s) for s in sents) or [0]
    n_sent = max(1, len(sents))
    chars = max(1, len(body))
    endings = Counter(ending_class(s) for s in sents)
    total_end = max(1, sum(endings.values()))
    metrics = {
        "n_chars": len(body),
        "n_sentences": len(sents),
        "n_paragraphs": len(paras),
        "n_headings": sum(1 for s in own if s["kind"] == "heading"),
        "sent_len_mean": statistics.fmean(lens),
        "sent_len_median": statistics.median(lens),
        "sent_len_p90": lens[min(len(lens) - 1, int(len(lens) * 0.9))],
        "para_len_mean": statistics.fmean([len(p) for p in paras]) if paras else 0.0,
        "sents_per_para": len(sents) / max(1, len(paras)),
        "comma_per_sent": body.count("、") / n_sent,
        "exclaim_rate": sum(body.count(c) for c in "！!") / n_sent,
        "question_rate": sum(body.count(c) for c in "？?") / n_sent,
        "ellipsis_rate": (body.count("…") + body.count("...")) / n_sent,
        "paren_rate": sum(body.count(c) for c in "（(") / n_sent,
        "kanji_ratio": _ratio(body, r"[一-鿿]"),
        "hiragana_ratio": _ratio(body, r"[ぁ-ゟ]"),
        "katakana_ratio": _ratio(body, r"[゠-ヿ]"),
        "ascii_ratio": _ratio(body, r"[A-Za-z0-9]"),
        "heading_per_1k": 1000 * sum(1 for s in own if s["kind"] == "heading") / chars,
        "list_ratio": sum(1 for s in own if s["kind"] == "list") / max(1, len(own)),
        "endings": {name: endings.get(name, 0) / total_end for name in ENDING_NAMES},
    }
    polite = sum(endings.get(n, 0) for n in _POLITE)
    plain = sum(endings.get(n, 0) for n in _PLAIN)
    # share of polite (です・ます) endings among polite + plain; 0.5 when undecidable
    metrics["polite_share"] = polite / (polite + plain) if polite + plain else 0.5
    counts = {name: len(p.findall(body)) for name, p in PRONOUNS.items()}
    total = sum(counts.values())
    metrics["first_person_per_1k"] = 1000 * total / chars
    metrics["pronouns"] = {k: (v / total if total else 0.0) for k, v in counts.items()}
    return metrics


def _js_divergence(p: dict, q: dict) -> float:
    """Jensen-Shannon divergence (base 2, in [0, 1])."""
    keys = set(p) | set(q)
    m = {k: (p.get(k, 0) + q.get(k, 0)) / 2 for k in keys}

    def kl(a: dict) -> float:
        return sum(a[k] * math.log2(a[k] / m[k]) for k in keys if a.get(k, 0) > 0)

    return (kl(p) + kl(q)) / 2


def distance(generated: dict, reference: dict) -> dict:
    """Per-metric distances (each in [0, 1]) and their mean. Lower is closer."""
    scalar = {}
    for key in SCALAR_METRICS:
        g, r = generated[key], reference[key]
        scale = max(abs(r), abs(g), 1e-9)
        scalar[key] = min(1.0, abs(g - r) / scale)
    endings = _js_divergence(generated["endings"], reference["endings"])
    gp, rp = generated["pronouns"], reference["pronouns"]
    # undefined when either side uses no first-person pronoun at all
    pronouns = _js_divergence(gp, rp) if sum(gp.values()) and sum(rp.values()) else None
    length = min(
        1.0, abs(generated["n_chars"] - reference["n_chars"]) / max(1, reference["n_chars"])
    )
    parts = [statistics.fmean(scalar.values()), endings]
    if pronouns is not None:
        parts.append(pronouns)
    return {
        "overall": statistics.fmean(parts),
        "endings_js": endings,
        "pronouns_js": pronouns,
        "length": length,
        "scalar": scalar,
    }
