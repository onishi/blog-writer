# 開発者向けガイド

利用方法はルートの [README.md](../README.md)、要件は [SPEC.md](SPEC.md)、計画は [ROADMAP.md](ROADMAP.md) を参照。

## リポジトリ構成

```text
learning/                  Python CLI（bw）・学習・評価
  src/bw/
    cli.py                 コマンド定義
    db.py                  SQLite 接続とマイグレーション
    migrations/NNNN_*.sql  スキーマ（連番、追加のみ）
    hatena.py              はてなブログのエクスポート（MT 形式）パーサー
    normalize.py           HTML／Markdown → セグメント、フッター検出
    importer.py            冪等な取り込み、版の履歴
    split.py               近似重複のグループ化と学習・検証・テストの分割
    corpus.py              記事の読み出し口（保留記事のガード）
    llm.py                 LLM プロバイダー（fake／gemini／anthropic／record／replay）
    features.py            統計的な文体特徴と距離
    evaluation.py          評価タスク、ベースライン、評価
    style.py               記事ごとの文体の特徴（統計、LLM による文体分析）
    cluster.py             文体クラスタ（k-means）と LLM による名前付け
    profile.py             文体プロファイル（時期・全体・クラスタのルールと根拠）
    search.py              学習用記事の検索（文字 bigram の BM25）
    generate.py            参考記事の選択、プロンプト組み立て、条件ごとの生成
    leaks.py               参考記事の事実の伏せ字と、出力に混ざっていないかの検出
    judge.py               条件名を隠した LLM による採点と集計
    blind.py               本人のブラインド比較（HTML の書き出し、回答の取り込み）
    experiment.py          プロファイルの版の比較・昇格・ロールバック
    release.py             テスト用の記事での最終判定（唯一の読み出し口）と評価の経過
    artifact.py            成果物の書き出し（export）と検証（verify）
    jsonschema.py          JSON Schema の部分集合の検証器（標準ライブラリだけ）
  tests/                   pytest
apps/web/                  執筆サービス（Cloudflare Workers、Hono。D1・R2）
packages/schema/           JSON Schema（Python と TypeScript の共通契約）
packages/artifact-loader/  成果物の読み込みと検証（Node、依存なし。`node verify.mjs <dir>`）
packages/writing-engine/   成果物から生成プロンプトを組み立てる（TypeScript、依存なし。ADR 0010）
tests/fixtures/            架空のテストデータとその生成スクリプト
datasets/ models/ evaluations/   実データ（Git 管理外）
docs/                      仕様・計画・ADR・報告
```

`apps/web/` は執筆サービス（Hono / Workers / D1 / R2）。`npm test` は Workers の実行環境を手元で動かして試す（ADR 0011）。テストの LLM は `fake`（ADR 0012）。画面は `ui/`（React / Vite）で、`npm run build` で `dist/` に出す（ADR 0013）。Node は 22.18 以上（TypeScript をそのまま実行するため。CI は 24）。

## セットアップとテスト

```sh
python3 -m venv learning/.venv
learning/.venv/bin/pip install -e 'learning[dev,gemini]'
cd learning
.venv/bin/pytest -q
.venv/bin/ruff check src tests ../tests/fixtures
.venv/bin/ruff format --check src tests ../tests/fixtures
```

テストは fake プロバイダーとサンプルだけを使い、外部 API を呼ばない。CI（`.github/workflows/learning.yml`）も同じ。

サンプルデータを作り直すとき：

```sh
python3 tests/fixtures/make_hatena_fixture.py > tests/fixtures/hatena-sample.txt
```

出力は決定的で、CI で差分がないことを確かめている。

## 執筆サービスの配置（Cloudflare）

`apps/web` で行います。D1 の ID は `wrangler.jsonc` にあります（秘密ではありません）。

```sh
npx wrangler d1 migrations apply blog-writer --remote   # マイグレーションを足したとき
npm run build && npx wrangler deploy                    # 画面と Worker
npx wrangler secret put GEMINI_API_KEY                  # 鍵は対話で入れる。ファイルやチャットに書かない
npx wrangler secret put HATENA_API_KEY                  # 任意：はてなブログへの下書き投稿（HATENA_ID・HATENA_BLOG_ID も。ADR 0023）
```

- 置き場所は `https://blog-writer.wagaya.org`（カスタムドメイン）。`workers.dev` は止めてあります。
- ログインは Wagaya ID（ADR 0014）。次がそろうまで、`/api/*` はすべて 503 で拒否します。
  - `vars` の `WAGAYA_CLIENT_ID`。
  - 秘密の値：`WAGAYA_CLIENT_SECRET`、`SESSION_SECRET`、`ALLOWED_SUBS`、`SERVICE_TOKEN`。
- アプリの登録と `WAGAYA_CLIENT_SECRET` の設定は、Wagaya ID リポジトリの `scripts/provision-app.mjs` で行います。コールバックは `https://blog-writer.wagaya.org/auth/callback`。
- 使える人は `ALLOWED_SUBS`（Wagaya ID の `sub` をカンマ区切り）。登録されていない人がログインすると、その画面に `sub` が出ます。

## データモデル（SQLite）

| テーブル | 内容 |
|---|---|
| `sources` | 取り込み元（ブログ）と取り込み設定 |
| `source_articles` | 記事。原文、セグメント、正規化本文、ハッシュ、分割、近似重複グループ |
| `source_article_versions` | 再取り込みで置き換えられた原文の履歴（追記のみ） |
| `learning_articles`（ビュー） | 学習・検索に使ってよい記事：学習用、公開済み、除外なし |
| `settings` | 分割の設定（シード、比率、しきい値）など |
| `learning_jobs`, `job_failures` | ジョブの状態と失敗した項目 |
| `llm_calls` | LLM 呼び出しの記録（モデル、プロンプト版、入力ハッシュ、トークン、時間） |
| `eval_datasets`, `eval_tasks` | 評価データの版と執筆依頼 |
| `generation_runs` | 生成結果（条件、モデル、プロンプト版、入力ハッシュ、使ったプロファイルと参考記事、選んだクラスタ） |
| `evaluation_runs` | 評価結果（条件ごとの要約と記事ごとの詳細） |
| `style_features` | 記事ごとの文体の特徴（統計、LLM による文体分析と根拠の引用）。入力ハッシュで再計算を判定 |
| `cluster_runs`, `style_clusters` | クラスタリングの実行と、クラスタの名前・説明・中心・所属記事 |
| `style_profiles` | 文体プロファイルの版（状態、親版、使ったクラスタ、時期ごとの統計、タイトル） |
| `style_rules` | プロファイルのルール（層、範囲、時期、出どころ、信頼度、根拠） |

スキーマを変えるときは `learning/src/bw/migrations/` に連番の SQL を追加する。既存のマイグレーションは書き換えない。

## 守ること

- 学習・検索で記事を読むときは `corpus.learning_articles()` を使う。検証・テスト記事は `corpus.held_out_articles()` だけから読む。テスト用は `allow_test=True` が必要で、読んだ記録が残る。
- LLM は `llm.call()` を通して呼ぶ。呼び出しは `llm_calls` に記録される。
- プロンプトを変えたら `*_PROMPT_VERSION` を上げる。入力ハッシュが変わり、再生成の対象になる。
- 記事本文はプロンプトの中でタグで囲み、データとして渡す。
- 実データ、校正履歴、API キーはコミットしない。

## セグメントの種類

| kind | 本人の文章として扱う | 例 |
|---|---|---|
| `heading`, `paragraph`, `list`, `footnote` | はい | 見出し、段落、箇条書き、脚注 |
| `quote`, `code`, `embed`, `table` | いいえ | 引用、コード、埋め込み、表 |
| `footer` | いいえ | 複数の記事の末尾に繰り返される定型文 |
