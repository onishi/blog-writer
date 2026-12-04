# 0002. Python の環境と依存

- 状態：採用
- 日付：2026-12-04
- フェーズ：0

## 背景

SPEC は Python・SQLite・CLI を基本とし、依存管理に uv を候補としている。ライブラリは必要性を検証してから入れる方針。

## 決定

- Python 3.12 以上。パッケージは `learning/pyproject.toml`（setuptools）で定義し、pip でも uv でも入れられるようにする。
- 実行時の依存はなし（標準ライブラリのみ）。LLM の SDK は追加の依存（Gemini は `[gemini]`、Anthropic は `[anthropic]`）、pytest と ruff は開発用（`[dev]`）。
- HTML の解析、MinHash、統計は標準ライブラリで書く。
- CLI は argparse。

## 理由

Phase 0 の処理は標準ライブラリで足りる。依存が少ないほど再現しやすい。開発環境に uv がまだ入っていないため、uv を必須にしなかった。

## 影響・見直す条件

- ロックファイルはまだない。依存が増えたら uv を正式に採用し、`uv.lock` を管理する。
- 形態素解析（SudachiPy など）は Phase 1 で必要性を検証する（ADR 予定）。
