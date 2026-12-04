# 0003. LLM プロバイダーの抽象化

- 状態：採用
- 日付：2026-12-04
- フェーズ：0

## 背景

SPEC は外部 LLM API を初期の候補とし、プロバイダーの抽象化と、実 API を使わない fixture モードを求めている。

## 決定

- `llm.Provider` は `complete(LLMRequest) -> LLMResponse` だけを持つ。
- 実装は 4 つ：
  - `fake`：オフラインで決定的。テストと CI 用で、既定値（意図しない課金を防ぐため）。
  - `gemini`：Google の公式 SDK（google-genai）。実際の LLM の既定。既定のモデルは `gemini-3.8-flash`（安定版）。構造化出力は `response_json_schema`（JSON Schema）。プロンプトの遮断、出力上限、安全性による停止はエラーにする。出力トークンには思考のトークンも含める。
  - `anthropic`：Anthropic の公式 SDK。選択肢として残す。既定のモデルは `claude-opus-5-5`、effort は `medium`。構造化出力は `output_config.format`（JSON Schema）。モデルが応答を断った場合は、サーバー側の代替モデル（`fallbacks: "default"`）に回す。
  - `record`：実際のプロバイダー（`BW_RECORD_PROVIDER`、既定は gemini）を呼び、応答を保存する。
  - `replay`：保存した応答を返す。ない場合はエラー。
- すべての呼び出しを `llm_calls` に記録する（モデル、プロンプト版、入力ハッシュ、トークン、時間、終了理由）。
- 入力ハッシュはモデル、プロンプト版、system、user、スキーマから計算し、再実行の判定と record／replay の鍵に使う。

## 理由

評価の再現と費用の管理には、呼び出しを 1 か所に集めて記録することが要る。record／replay にすると、実 API の結果を固定して評価を再現できる。

## 変更履歴

- 2026-12-04：実際に使う LLM を Gemini にした（利用者の希望）。Anthropic の実装は残す。

## 影響・見直す条件

- 費用は記録していない（トークン数だけ）。料金は変わるので、集計するときに別途計算する。
- 他社のプロバイダーや、ローカル LLM を比べるときは実装を追加する（Phase 8）。
