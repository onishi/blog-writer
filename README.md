# Blog Writer

自分の過去のブログ記事から文体と編集方針を学び、自分らしい文章を書く手伝いをするツールです。記事を代わりに書く AI ではなく、「自分の文章を書く能力」を持つ AI を育てることを目指しています。

> **現在の状態：Phase 0（ローカルのデータセット・評価設計）**
> 使えるのはローカルの CLI だけです。はてなブログの記事を取り込み、評価用データを作り、通常の LLM（ベースライン）がどれだけ本人の文体から離れているかを測れます。文体の学習や執筆画面はまだありません。今後の予定は [docs/ROADMAP.md](docs/ROADMAP.md) を見てください。

## できること（Phase 2 まで）

- はてなブログのエクスポートファイルの取り込み（何度実行しても重複しません）
- 本文の正規化：引用・コード・埋め込み・定型フッターを本人の文章から分けます
- 学習用・検証用・テスト用への記事の分割（似た記事は同じ側に入ります）
- 文体の分析：記事ごとの特徴、文体のクラスタ、時期とモードに分けた文体プロファイル
- 自分の執筆依頼から、プロファイルと過去記事を使って記事を書く（`bw write`）
- 評価：執筆依頼から書かせた記事と原文を、統計・LLM の採点・本人のブラインド比較で比べる

## 必要なもの

- Python 3.12 以上
- 実際の LLM で試す場合：Gemini API の API キー（下記）

## インストール

```sh
python3 -m venv learning/.venv
learning/.venv/bin/pip install -e 'learning[gemini]'
source learning/.venv/bin/activate   # これで `bw` コマンドが使えます
```

[uv](https://docs.astral.sh/uv/) を使う場合は `uv venv learning/.venv && uv pip install -p learning/.venv -e 'learning[gemini]'` でも構いません。

## まず試す（架空のサンプル記事で）

API キーなし、費用なしで一通り動かせます。リポジトリのルートで実行します。

```sh
bw import tests/fixtures/hatena-sample.txt --blog-url https://sample.example.com
bw split --ratios 0.6,0.2,0.2      # サンプルは記事が少ないので検証用を多めにする
bw make-eval-tasks                  # 既定は fake（オフラインのダミー出力）
bw baseline
bw evaluate
bw status
```

データは `datasets/bw.sqlite` に保存されます。サンプルで試したあと実データを入れるときは、このファイルを消すか、`--db` か環境変数 `BW_DB` で別のファイルを指定してください。

## 自分のブログで使う

1. はてなブログの管理画面から記事をエクスポートします（Movable Type 形式のテキストファイル）。
2. 取り込みと分割をします。分割の比率と乱数のシードは最初の実行で固定され、あとから変えられません。

   ```sh
   bw import ~/Downloads/example.hatenablog.com.export.txt --blog-url https://example.hatenablog.com
   bw split                           # 既定：学習 90% / 検証 5% / テスト 5%
   ```

   フッターは複数の記事の末尾に繰り返し出てくる段落から自動で見つけます。見つからない定型文は `--footer-pattern '正規表現'` で指定できます。

3. Gemini の API キーを設定します。キーは [Google AI Studio](https://aistudio.google.com/apikey) で作れます。

   ```sh
   export GEMINI_API_KEY=...
   ```

4. 評価タスクとベースラインを作ります。**ここから API の利用料がかかります。** まず `--max-calls` で件数を絞って試してください。

   ```sh
   bw make-eval-tasks --provider gemini --max-calls 5
   bw baseline --provider gemini --max-calls 5
   bw evaluate
   ```

   どのコマンドも途中で止めて再実行すると、終わった分は飛ばして続きから処理します。失敗した記事は `bw status` の `open_failures` に出て、再実行すると処理し直します。

### 文体のクラスタを見る

学習用の記事を文体の特徴でグループに分け、各グループに名前と説明を付けます。

```sh
bw extract --llm --provider gemini   # 記事ごとの文体分析（記事 1 件につき LLM を 1 回呼ぶ）
bw cluster --provider gemini         # クラスタに分けて名前を付ける（LLM を 1 回呼ぶ）
bw cluster --provider gemini --k 4   # クラスタの数を指定する
bw clusters                          # 最新の結果を表示する
```

使うのは学習用の記事のうち、本人の文章が 300 字以上のものだけです（評価用の記事は使いません）。クラスタの数は指定しなければ、まとまりの良さ（シルエット係数）がいちばん高いものを選びます。結果はクラスタごとに、名前、説明、統計上の特徴（全体平均からのずれ）、年ごとの記事数、代表的な記事です。

### 文体プロファイルを作って書かせる

クラスタの結果をもとに、文体プロファイル（「この人はこう書く」というルールの集まり）を作ります。

```sh
bw build-profile --provider gemini   # プロファイルを作る（LLM を 1 回呼ぶ）
bw profile                           # 今のプロファイルを表示する（-v で古い時期と根拠の引用も）
bw search "ホームベーカリー"          # 学習用の記事をテーマで探す
```

プロファイルには次の 2 種類のルールが入ります。

- 統計から作るルール：です・ます調の割合、一人称、文の長さ、見出しの数など。
- LLM が抜粋を読んで作るルール：言い回しの癖、導入と締め方、タイトルの付け方など。根拠の引用が付き、本文に見つからない引用には印が付きます。

ルールは全体とクラスタごとに分かれ、時期でも分かれます。直近 5 年（最新の記事の年から数えて）を「今の書き方」とし、それより前は「当時の傾向」として残します。書かせるときは今の書き方だけを使います。作り直すと前のプロファイルは引退し、新しいものが有効になります（`--draft` を付けると有効にしません）。

評価用の執筆依頼について、条件を変えて書かせて比べます。

```sh
bw baseline --provider gemini                            # 通常の LLM（依頼だけ）
bw generate --provider gemini --condition rag_only       # 依頼＋本人の過去記事の抜粋
bw generate --provider gemini --condition profile_rag    # 依頼＋プロファイル＋過去記事の抜粋
bw evaluate
```

検証用の記事は少ないので（評価に使える長さのものは数件）、学習用の記事からも評価タスクを作れます。

```sh
bw make-eval-tasks --provider gemini --source train-loo   # 学習用の記事から 20 件（--limit で変更）
bw generate --provider gemini --condition profile_rag --dataset <評価データの ID>
```

評価データの ID は `bw status` の `eval_datasets` で確かめます。`--dataset` を省くと最後に作った評価データを使います。学習用の記事から作ったタスクでは、その記事自身を参考記事に使わず、その記事だけを根拠にしたプロファイルのルールも外します（プロファイルの統計にはその記事も含まれます）。

過去記事は、テーマが近い記事、同じ文体クラスタの代表記事、最新の記事の順に、合計 6000 字（`--budget` で変更）まで抜粋して渡します。過去記事は書き方の見本としてだけ使います。そこに書かれた出来事や固有名詞が新しい記事に混ざらないよう、次のようにしています。

- 同じシリーズの記事（タイトルに「田んぼの学校」のような共通の語がある記事）は 1 件までにする。
- 抜粋の中の人名・地名・はてな ID・URL・数字・珍しいカタカナや英字の語を「〇〇」に伏せる。依頼にある語と、6 記事以上で使っている語は残す。
- 依頼にない事実や体験を書かないよう指示する。

### 自分の依頼で記事を書かせる

テーマと盛り込む内容を渡すと、プロファイルと過去記事を使って記事を書きます。

```sh
bw write --provider gemini --theme "ぬか漬けを始めた" \
  --point "始めたきっかけ" --point "失敗したこと" --point "続けるコツ" \
  --purpose "始めたい人の背中を押す" --length 1500 --out draft.md
```

| オプション | 意味 |
|---|---|
| `--theme`、`--point`（繰り返し可）、`--purpose`、`--audience`、`--length` | 執筆依頼。`--brief 依頼.json` でまとめて渡すこともできる |
| `--pin <記事 ID>[:観点,…]` | 必ず参考にする過去記事。観点は `vocabulary`（語彙）、`structure`（構成）、`mood`（雰囲気）、`logic`（論理展開）。記事 ID は `bw search` で調べる |
| `--mode <番号>` | 書き方のモード（文体クラスタ）を指定する。番号は `bw profile` で見る。省くと依頼に合うものを選ばせる |
| `--no-profile` | プロファイルを使わず、過去記事だけで書く |
| `--again` | 同じ依頼でも書き直す（省くと前に書いたものを返し、LLM は呼ばない） |

書いた記事は標準出力（`--out` でファイル）に、生成 ID と使った参考記事は標準エラーに出ます。依頼にある事実だけを書くよう指示していますが、読み返して確かめてください。

### 評価結果の読み方

`bw evaluate` は、条件ごとに原文との距離（0 が同じ、大きいほど遠い）を出します。

| 列 | 意味 |
|---|---|
| `overall` | 文長・句読点・文字種などの指標と、語尾の分布の距離の平均 |
| `endings` | 語尾（です・ます／だ・である／た など）の分布の違い |
| `pronoun` | 一人称（僕／私／俺）の使い分けの違い。どちらかが一人称を使っていなければ `-` |
| `polite` | です・ます調の割合の違い |
| `length` | 文字数の違い |
| `±se` | `overall` の標準誤差。条件どうしの差がこれより小さければ、偶然の範囲かもしれない |
| `<plain` | 同じタスクで `plain_llm` より原文に近かったタスクの割合 |
| `leaks` | 参考にした過去記事にあって、依頼にない語が出力に出た数（1 記事あたり）。通常の LLM の出力にもある語は数えない |

条件 `human_other` は、同じ本人が書いた別の記事（文字数が近い 5 件）と原文の距離の平均です。本人どうしでもこのくらい離れる、という目安として見てください。`plain_llm` がこれより大きく離れていれば、通常の LLM は本人の文体から外れているということです。この指標は統計だけを見ています。本人らしさを判断する唯一の基準ではありません。

### LLM に採点させる

統計の距離は言い回しの癖を測れないので、LLM にも比べさせます。

```sh
bw judge --provider gemini --dataset <評価データの ID>   # 1 タスクにつき 2 回 LLM を呼ぶ
bw judge --report-only --dataset <評価データの ID>       # 保存済みの採点を集計し直す
```

LLM には原文と、各条件の生成文を条件名を隠して A, B, C… として渡します。並び順はタスクごとに変え、2 回目は逆順にします（並び順による偏りを減らすため）。採点は 1〜5 で、語尾と一人称、言い回し、構成、温度感、総合（本人が書いたと信じられるか）です。それぞれに本文を引用した根拠が付きます。依頼にない具体的な事実を書いていればそれも挙げます。

| 列 | 意味 |
|---|---|
| `overall` ほか | 採点の平均（大きいほど本人らしい） |
| `rank` | 本人らしい順に並べたときの平均順位（1 が最も本人らしい） |
| `1st` | 1 位になった割合 |
| `fabric.` | 依頼にない事実として挙げられた数（1 記事あたり） |

`rounds agreeing on first place` は、並び順を変えた 2 回で 1 位が一致した割合です。低ければ LLM の判断が並び順に左右されています。

### 自分で比べる（ブラインド比較）

最後に判断するのは本人です。条件名を伏せたページを作り、ブラウザで順位を付けます。

```sh
bw blind-export --dataset <評価データの ID>     # evaluations/blind-<ID>.html を書き出す
# ページを開いて、タスクごとに自分らしい順に 1 位から順位を付け、「回答を保存」で JSON を保存
bw blind-import ~/Downloads/blind-answers-<ID>.json   # 取り込んで集計する
bw judge --human --dataset <評価データの ID>    # 取り込んだ回答を集計し直す（LLM は呼ばない）
```

- 各タスクに、依頼と各条件の生成文が A, B, C… として並びます。ページには条件名を入れていないので、ソースを見ても分かりません。元の記事は折りたたんで置いてあります。
- 依頼にない事実や間違った事実があれば印を付けます。メモも残せます。
- 回答はブラウザに自動で残ります。途中まで答えたところで保存して取り込むこともできます。同じ回答を取り込み直しても二重には数えません。
- 集計は LLM の採点と同じ表で、採点の列は `-`、`rank`・`1st`・`fabric.`（印を付けた割合）が本人の判断です。
- ページは手元のファイルで、外には送りません。`evaluations/` は Git に入りません。

## コマンド

| コマンド | 内容 |
|---|---|
| `bw import FILE` | はてなブログのエクスポートを取り込む |
| `bw split` | 学習・検証・テストに分ける（一度決まった記事の分割は変わらない） |
| `bw make-eval-tasks` | 検証用の記事から執筆依頼を作る（本人の文章が 300 字未満の記事は使わない。`--min-chars` で変更。`--source train-loo` で学習用の記事から） |
| `bw baseline` | 通常の LLM で記事を生成する |
| `bw extract` | 学習用の記事の文体の特徴を取る（`--llm` で LLM による文体分析も） |
| `bw cluster` | 学習用の記事を文体でクラスタに分け、LLM で名前を付ける（`--k` で数を指定、`--no-name` で名前なし） |
| `bw clusters` | クラスタの結果を表示する（既定は最新） |
| `bw build-profile` | 文体プロファイルを作る（`--stats-only` で LLM なし、`--draft` で有効にしない） |
| `bw profile` | プロファイルを表示する（既定は有効なもの。`-v` で古い時期と根拠も） |
| `bw search QUERY` | 学習用の記事をテーマで探す |
| `bw write` | 自分の依頼から、自分の文体で記事を書く（`--pin`、`--mode`） |
| `bw generate` | 過去記事やプロファイルを使って評価用の依頼から記事を生成する（`--condition rag_only` / `profile_rag`） |
| `bw evaluate` | 生成文と原文の距離を測る（`--json` で詳細） |
| `bw judge` | 条件名を隠して LLM に採点させる（`--rounds` で回数、`--report-only` で集計だけ、`--human` で本人の回答を集計） |
| `bw blind-export` | 本人が条件名を伏せて比べるための HTML を書き出す |
| `bw blind-import` | ブラインド比較の回答 JSON を取り込んで集計する |
| `bw status` | 記事数、分割、評価データ、LLM の使用量、最近のジョブ |

## 設定（環境変数）

| 変数 | 既定値 | 内容 |
|---|---|---|
| `BW_DB` | `datasets/bw.sqlite` | データベースのパス |
| `BW_PROVIDER` | `fake` | `fake`（オフライン）／`gemini`／`record`（呼び出して保存）／`replay`（保存済みを再生） |
| `BW_MODEL` | `gemini-3.8-flash` | 使うモデル（例：`gemini-4-hydrogen`） |
| `BW_CASSETTES` | `datasets/cassettes` | `record`／`replay` の保存先 |
| `GEMINI_API_KEY` | なし | Gemini の API キー |

## データとプライバシー

- 記事本文、評価データ、生成結果、LLM の記録はすべて `datasets/` 以下のローカルファイルにだけ保存します。`datasets/`・`models/`・`evaluations/` は Git の管理外です。
- `--provider gemini` を使うと、記事本文（`make-eval-tasks` は検証用、`extract`・`cluster`・`build-profile`・`generate`・`write` は学習用の記事）と執筆依頼が Google の Gemini API に送られます。無料枠では、送った内容が Google の製品改善に使われることがあります。下書きなど公開していない文章を扱うときは、Gemini API の利用規約を確認してください。
- 記事の原文は書き換えずに保存します。再取り込みで本文が変わった場合も、前の版を残します。

## ドキュメント

| ファイル | 内容 |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | プロダクト仕様 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 開発計画（フェーズごとのタスクと完了条件） |
| [docs/development.md](docs/development.md) | 開発者向け：構成、テスト、データモデル |
| [docs/adr/](docs/adr/) | 技術選定の記録 |
| [docs/reports/](docs/reports/) | フェーズごとの報告 |
