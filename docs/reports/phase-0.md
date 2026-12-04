# Phase 0 報告

- 日付：2026-12-04
- 範囲：[ROADMAP.md](../ROADMAP.md) Phase 0（ローカルデータセット・評価設計）

## 実装したもの

| ROADMAP | 内容 | 場所 |
|---|---|---|
| 0-A | リポジトリ雛形、CI（fixture のみ）、README、ADR 0001–0005 | `learning/`, `.github/workflows/`, `docs/adr/` |
| 0-B | SQLite スキーマとマイグレーションの仕組み | `learning/src/bw/migrations/`, `db.py` |
| 0-C | はてなブログのエクスポート（MT 形式）の取り込み。冪等、原文の履歴、失敗一覧 | `hatena.py`, `importer.py` |
| 0-D | 正規化：見出し・段落・箇条書き・脚注／引用・コード・埋め込み・表／フッターの自動検出 | `normalize.py` |
| 0-E | 近似重複のグループ化と、固定される分割。保留記事のガード | `split.py`, `corpus.py` |
| 0-F | 評価タスク（ブリーフ）、漏れの検査、ベースライン生成、統計評価、LLM 抽象化（fake／gemini／anthropic／record／replay） | `evaluation.py`, `llm.py`, `features.py` |

CLI：`import`, `split`, `make-eval-tasks`, `baseline`, `evaluate`, `status`

## 完了条件の結果

| 完了条件 | 結果 | 根拠 |
|---|---|---|
| 新しい環境で README の手順どおりに再現できる | 合格（fixture） | 新しい venv で README の手順を実行し、同じ件数・同じ記事 ID になることを確認。`test_ids_are_reproducible_across_databases` |
| 再取り込みで重複しない | 合格 | `test_reimport_is_idempotent`、本文変更時は `test_changed_entry_keeps_id_and_split_and_history` |
| 検証・テスト記事が学習・検索に混入しない | 合格（仕組み） | `learning_articles` ビューと `corpus.py` のガード。`test_learning_articles_are_train_only`, `test_test_split_needs_explicit_permission`, `test_new_articles_do_not_move_existing`。検索は Phase 1 で、このビューを使うこと |
| ベースラインの評価結果が `EvaluationRun` に残る | 合格（fixture） | `test_pipeline_with_fake_provider` |
| fixture でしか確認していないことを明記 | 本報告の下記 | — |

テスト：32 件すべて合格。ruff check／format も通過。

## 計測値（架空のサンプル、fake プロバイダー）

| 項目 | 値 |
|---|---|
| 記事 | 35（公開 34、下書き 1、BASENAME なし 1） |
| 近似重複グループ | 34（再掲記事 1 組を検出） |
| 分割（0.6／0.2／0.2） | 学習 15、検証 10（うち下書き 1）、テスト 10 |
| 評価タスク | 9（漏れの検査で除外 0） |
| 評価（距離、小さいほど近い） | `human_other` 0.183、`plain_llm` 0.224 |

fake プロバイダーの出力はダミーなので、この評価の数値に意味はない。仕組みが最後まで動くことの確認だけ。

## 実データで確かめたこと／fixture でしか確かめていないこと

**実データでは何も確かめていない。** 実記事の提供がないため、すべて架空のサンプル（`tests/fixtures/hatena-sample.txt`）で動作を確認した。SPEC §12 のとおり、文体再現性は未検証として扱う。

また、実際の LLM の API はまだ一度も呼んでいない。`gemini` プロバイダーは SDK の型と引数が合うことと、スタブの応答の扱いまでは確かめたが、実際の応答（構造化出力、トークン数）は確かめていない。

## 未解決事項・既知の制約

- 実データ：記事数、エクスポートの実際の HTML の形（埋め込み、はてな記法から変換された部分、フッター）。
- 予算と使うモデル：Gemini を使う。既定は `gemini-3.8-flash`。費用はトークン数だけ記録していて、金額は出していない。
- 分割の比率：サンプルでは 0.6／0.2／0.2 にした。実データでは既定の 0.9／0.05／0.05 を想定。記事が数百件以下なら、検証用が少なすぎないか確認が要る。
- 評価：統計の距離だけ。LLM による評価と本人のブラインド比較は Phase 2–3。`human_other` は文字数の近い学習用の記事 1 件との比較で、ばらつきが大きい。
- 近似重複のしきい値 0.7 は実データで調整する（ADR 0004）。
- 漏れの検査（ブリーフの文字 8-gram のうち原文にある割合が 0.2 超で除外）のしきい値も実データで調整する。
- 文の区切りと語尾の分類は規則ベースの簡易版。形態素解析の要否は Phase 1 で決める。

## 次フェーズへの申し送り

1. 実際のエクスポートを取り込み、`bw status` で件数・分割・フッターの検出結果を確認する。
2. `--provider gemini --max-calls 5` で評価タスクとベースラインを少数作り、ブリーフの質と漏れのスコアを目で確かめる。
3. 問題がなければ Phase 1（特徴抽出・検索）へ。特徴抽出と検索は `corpus.learning_articles()` だけを使うこと。
