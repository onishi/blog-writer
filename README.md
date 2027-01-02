# Blog Writer

自分の過去のブログ記事から文体と編集方針を学び、自分らしい文章を書く手伝いをするツールです。記事を代わりに書く AI ではなく、「自分の文章を書く能力」を持つ AI を育てることを目指しています。

> **現在の状態：実用 MVP（Phase 7）と外部連携（Phase 9）まで。執筆サービスは https://blog-writer.wagaya.org で動いています（Wagaya ID でログイン）**
> 手元の CLI で過去記事から文体を学んで成果物にし、執筆サービスに送ります。執筆サービスでは、依頼（下書き・メモも書けます）から企画 → 構成 → 本文を段階ごとに承認して書き、段落ごとの修正・校正をして完成にします。完成した記事は、はてなブログに下書きとして送れます。完成した記事の校正は手元に取り込んで、本人が承認した好みとして次の執筆に反映します。Phase 8（重みの学習）は、本人の記事での追加学習を試して採らないと決めました。選好学習は、完成した記事がたまってから判断します。今後の予定は [docs/ROADMAP.md](docs/ROADMAP.md) を見てください。

## できること

手元の CLI（`bw`）：

- はてなブログのエクスポートファイル、WordPress・note のエクスポートファイル（WXR）、Markdown ファイルのフォルダ（Zenn・Qiita・Hugo・Jekyll など）の取り込み（何度実行しても重複しません）
- 本文の正規化：引用・コード・埋め込み・定型フッターを本人の文章から分けます
- 学習用・検証用・テスト用への記事の分割（似た記事は同じ側に入ります）
- 文体の分析：記事ごとの特徴、文体のクラスタ、時期とモードに分けた文体プロファイル
- 自分の執筆依頼から、プロファイルと過去記事を使って記事を書く（`bw write`）
- 評価：執筆依頼から書かせた記事と原文を、統計・LLM の採点・本人のブラインド比較で比べる
- プロファイルの改善：改善案と今の版を比べ、悪くならないものだけを有効にする。悪ければ前の版に戻す
- 成果物の書き出しと検証：執筆サービスが読む形（JSON Schema で定義）にまとめ、改ざんや欠けを検出する
- 校正からの学習：執筆サービスで完成にした記事の校正を取り込み、本人が承認した好みを次の成果物に入れる。毎日の自動実行もできる

執筆サービス（`apps/web`、Cloudflare Workers）：

- 成果物の登録・有効化・切り戻し
- 企画 → 構成 → 本文を段階ごとに承認して書く。テーマ 1 行からまとめて書くこともできる
- 段落ごとの部分修正・並べ替え・校正、完成した本文の Markdown／はてな記法での書き出し
- 完成した記事を、はてなブログに下書きとして送る
- 校正の負担の記録と、学習した好みの承認
- AI から使う MCP サーバー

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

   記事を Markdown ファイルで持っている場合（Zenn・Qiita CLI・Hugo・Jekyll・Obsidian など）は、フォルダを渡します。はてなブログと両方取り込むこともできます。

   ```sh
   bw import ~/src/zenn-content/articles --url-pattern 'https://zenn.dev/<ユーザー名>/articles/{slug}'
   ```

   1 ファイル 1 記事です。タイトル・日時・タグ・下書きかどうかは front matter（YAML か TOML）から読みます。`draft: true`・`published: false`・`private: true` の記事は下書きとして、学習に使いません。読み方の詳細は [docs/adr/0021-markdown-import.md](docs/adr/0021-markdown-import.md) にあります。

   WordPress（「ツール」→「エクスポート」）や note の書き出したファイル（WXR、XML）も、そのまま渡せます。中身を見て形式を判断します。

   ```sh
   bw import ~/Downloads/wordpress.2026-12-21.xml --blog-url https://blog.example.com
   ```

   投稿だけを取り込み、固定ページ・添付ファイル・ゴミ箱の記事は読みません。下書き・レビュー待ち・非公開・予約投稿は下書きとして、学習に使いません。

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

意味の近さでも探せます（Embedding、Gemini）。`bw embed --embedder gemini` で学習用の記事を埋め込むと、`bw search`・`bw write`・`bw generate`・`bw prompt-cases` に `--search hybrid` を付けて、文字の一致（BM25）と意味の近さを半々で混ぜて探せます。評価では BM25 より良いとは言えなかったので、既定は BM25 のままで、執筆サービスでも使っていません（[ADR 0024](docs/adr/0024-semantic-search.md)）。

プロファイルには次の 2 種類のルールが入ります。

- 統計から作るルール：です・ます調の割合、一人称、文の長さ、見出しの数など。
- LLM が抜粋を読んで作るルール：言い回しの癖、導入と締め方、タイトルの付け方など。根拠の引用が付き、本文に見つからない引用には印が付きます。

ルールは全体とクラスタごとに分かれ、時期でも分かれます。直近 5 年（最新の記事の年から数えて）を「今の書き方」とし、それより前は「当時の傾向」として残します。書かせるときは今の書き方だけを使います。最初に作ったプロファイルはすぐ有効になります。2 回目からは下書きとして作られ、比べてから有効にします（下の「プロファイルを改善する」）。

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
| `--like <記事 ID>[:観点,…]` | その記事と、文体が近い記事 2 件を必ず参考にする（同じシリーズの記事は除く）。文体が近い記事は `bw similar <記事 ID>` で確かめられる |
| `--mode <番号>` | 書き方のモード（文体クラスタ）を指定する。番号は `bw profile` で見る。省くと依頼に合うものを選ばせる |
| `--no-profile` | プロファイルを使わず、過去記事だけで書く |
| `--again` | 同じ依頼でも書き直す（省くと前に書いたものを返し、LLM は呼ばない） |

書いた記事は標準出力（`--out` でファイル）に、生成 ID と使った参考記事は標準エラーに出ます。`bw show <生成 ID>` で、その記事の依頼、参考記事、使ったプロファイルのルールとその根拠記事、採点の結果を確かめられます（`--output` で本文も、`-v` で統計のルールも表示）。依頼にある事実だけを書くよう指示していますが、読み返して確かめてください。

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

生成済みの記事を、条件名を伏せて比べます。元の DB に回答を残さず試すには、リポジトリ直下で仮想環境を有効にし、同期や自動処理の対象外に作業用のコピーを作ります。以下は macOS の例です。同じ端末で順に実行し、失敗したらそこで止めてください。

SQLite は WAL を使うので、DB ファイルだけをコピーすると直近の変更が抜けることがあります。元の DB は読み取り専用で開き、SQLite の `.backup` を使います。

```sh
source learning/.venv/bin/activate
umask 077
src="${BW_DB:-datasets/bw.sqlite}"
work=$(mktemp -d /private/tmp/bw-review.XXXXXXXX)
echo "$work"
sqlite3 -readonly "$src" ".backup '$work/review.sqlite'"
sqlite3 "$work/review.sqlite" "SELECT id, split FROM eval_datasets WHERE split IN ('validation', 'train_loo');"
```

コピーの照会には、SQLite が補助ファイルを作れるよう、書き込み可能な作業フォルダを使います。`-readonly` で開けない場合も、原因は WAL とは限りません。パスや権限を確認し、元の DB の読み取り専用指定は外さないでください。

一覧から、比較する条件がそろい、過去の回答が混ざらない ID を選びます。`read` の後に ID を入力して Enter を押します。

```sh
read -r ds
bw --db "$work/review.sqlite" blind-export --dataset "$ds" --conditions plain_llm,rag_only,profile_rag --out "$work/review.html"
```

`tasks` が 0 なら、ID と生成済みの条件を確認してください。1 件以上なら、作業フォルダの `review.html` を手元で開き、自分らしい順に 1 位から順位を付けます。「回答を保存」で `blind-answers-<ID>.json` を同じフォルダに保存し、実際のファイル名を確認します。比較中は再生成しないでください。

```sh
bw --db "$work/review.sqlite" blind-import "$work/blind-answers-$ds.json"
bw --db "$work/review.sqlite" judge --human --dataset "$ds"
```

取り込みと再集計にはコピーを指定します。外部 LLM は呼びません。各条件の件数が回答した組数と合うか確認してください。DB、HTML、回答は外部に共有しないでください。

- 各タスクに、依頼と各条件の生成文が A, B, C… として並びます。ページには条件名を入れていないので、ソースを見ても分かりません。元の記事は折りたたんで置いてあります。
- 依頼にない事実や間違った事実があれば印を付けます。メモも残せます。
- 回答はブラウザに自動で残ります。途中まで答えたところで保存して取り込むこともできます。同じ回答を取り込み直しても二重には数えません。
- 集計は LLM の採点と同じ表で、採点の列は `-`、`rank`・`1st`・`fabric.`（印を付けた割合）が本人の判断です。
- ページは手元のファイルで、外には送りません。`evaluations/` は Git に入りません。

### プロファイルを改善する

プロファイルを作り直したりルールを変えたりした案は、下書きとして作られます。今のプロファイルと同じ評価タスクで比べ、悪くならなかったものだけを有効にします。

```sh
bw build-profile --provider gemini                    # 作り直す（下書きになる）
bw derive-profile --drop <ルールID> --add "結論を最初に書く" --note "理由"   # 今の版のルールを外す・足す
bw compare-profiles <下書きのID> --provider gemini     # 今の版と比べる（約 75 回 LLM を呼ぶ）
bw promote <下書きのID>                                # 比べて悪くなければ有効にする
bw rollback --note "使ってみて合わなかった"            # 前の版に戻す
bw profiles                                           # 版の一覧、比較の結果、状態の変化の記録
```

- ルール ID は `bw profile --json` で見られます。
- `compare-profiles` は、最新の検証セットと学習記事のタスク（`--source train-loo`）の両方で、下書きと今の版にそれぞれ記事を書かせます。次の 3 つを比べます。
  - 原文との統計距離。
  - LLM の 2 択。順番を入れ替えて 2 回聞きます。
  - 依頼にない事実の数。
- 次のどれかに当たれば「悪化（worse）」で、有効にできません。
  - LLM が下書きを選んだ割合が 40% 未満。
  - 統計距離が 0.03 を超えて離れた。
  - 依頼にない事実が 1 記事あたり 0.3 個を超えて増えた。
- 悪化でなければ、下書きは `staged`（昇格待ち）になります。
- `promote` が有効にするのは、今の版と比べた最新の結果が悪化でなく、しかもプロンプトなどの版が今のコードと同じ場合だけです。プログラムを更新した後は比べ直してください。
- 比較で書かせた記事は、`evaluate`・`judge`・`blind-export` の結果には混ざりません。これらが使うのは、有効なプロファイルで書いた記事だけです。
- テスト用の記事は比較に使いません。最終的なリリース判定のためにとってあります。
- 閾値とその理由は [docs/adr/0008-profile-lifecycle.md](docs/adr/0008-profile-lifecycle.md) にあります。

### 経過を見る・最終判定する

```sh
bw eval-report                       # 評価・採点・版の比較・最終判定を時間順に並べる
bw release-check --provider gemini   # 有効なプロファイルをテスト用の記事で最終判定する
```

- `bw evaluate` と `bw judge` は、元の記事の時期（プロファイルの「今」と「以前」）ごとの結果も出します。古い時期の記事でだけ良くなっていないかを見られます。
- `release-check` は、テスト用の記事を読む唯一のコマンドです。次の流れで判定します。
  1. テスト用の記事から執筆依頼を作る。
  2. 3 つの条件で記事を書かせる：通常の LLM、過去記事だけ、プロファイル＋過去記事。
  3. 統計と LLM の採点で比べる。
- 合格（PASS）の条件は次のとおりです。
  - LLM の採点で、プロファイル＋過去記事がほかの 2 条件より多く選ばれる。
  - 平均順位が最も良い。
  - 統計の距離が通常の LLM より近い。
- テスト用の記事を読んだ回数は記録され、実行のたびに表示されます。
- 改善の途中で使うと、テスト用の記事に合わせて調整することになります。テスト用の記事が評価に使えなくなるので、リリースのときだけ使ってください。LLM を約 25 回呼びます（テスト用の記事が 5 件の場合）。
- `generate`・`judge`・`evaluate`・`blind-export`・`compare-profiles` は、テスト用の記事から作った評価データを受け付けません。

### 成果物を書き出す

学習の結果（有効なプロファイル、学習用の記事とその検索用の分割、文体の特徴、評価の集計）を、執筆サービス（Phase 5）が読む形にまとめます。

```sh
bw export                                  # models/wm_<ID>/ に書き出す
bw verify models/wm_<ID>                   # スキーマ・ハッシュ・参照を確かめる
node packages/artifact-loader/verify.mjs models/wm_<ID>   # 別のプロセス（Node）で同じ確認
```

- 成果物の ID は中身から決まります。同じ状態で書き出し直すと同じ ID になり、何も書き換えません。同じ ID で中身が違うものは拒否します。
- 検証用・テスト用の記事、除外した記事、下書きは入りません。書き出す前に、それらの ID や本文、API キーの値が入っていないかを調べ、見つかれば書き出しません。
- 中身は記事の本文を含むので、`models/` は Git に入りません。
- ファイル構成と互換性の決まりは [docs/adr/0009-artifact-contract.md](docs/adr/0009-artifact-contract.md) に、スキーマは `packages/schema/artifact/` にあります。
- 今の形式は `artifact-2` です。それより前に書き出した成果物は読めないので、`bw export` で書き出し直してください。

### 執筆サービス用の生成ロジックを確かめる

執筆サービス（Phase 5）は、成果物だけからプロンプトを組み立てます（`packages/writing-engine/`、TypeScript）。Python と同じプロンプトになることを、次の手順で確かめます。LLM は呼びません。Node 22.18 以上が必要です。

```sh
bw prompt-cases --out evaluations/prompt-cases.json      # Python が組み立てるプロンプト
node packages/writing-engine/check-cases.ts models/wm_<ID> evaluations/prompt-cases.json
```

- 成果物は、今の有効なプロファイルから書き出したものを使ってください。
- 比べるのは参考記事・選んだモード・プロンプトの全文です。1 文字でも違えば失敗になり、最初の違いを表示します。
- 詳しくは [docs/adr/0010-writing-engine.md](docs/adr/0010-writing-engine.md) にあります。

### 執筆サービスに成果物を送る（手元で試す）

執筆サービス（`apps/web`、Cloudflare Workers）は、手元の模擬環境でも動かせます。必要なのは Node 22.18 以上と `npm` です。Cloudflare への置き方は [docs/development.md](docs/development.md) にあります。

```sh
cd apps/web
npm install
printf 'AUTH_MODE=local\n' > .dev.vars        # 手元だけ、ログインなし（localhost 宛てにしか効かない）
npm run migrate:local
npm run build                                 # 画面を dist/ に書き出す
npm run dev                                   # http://localhost:8787（画面と API）

# 別の端末で
export BW_SERVICE_URL=http://localhost:8787
bw deploy                                     # 最新の成果物を送り、サービス側で検証して staged にする
bw remote activate wm_<ID>                    # 執筆に使う版にする（本人の承認）
bw remote rollback                            # 一つ前の版に戻す
bw remote list
```

- 送っても、すぐには執筆に使われません。`bw remote activate` で切り替えます。検証に通らなかった版は有効にできず、今の版がそのまま残ります。
- `POST /api/prompt` に依頼（`theme`、`key_points` など）を送ると、有効な版で組み立てたプロンプトが返ります。LLM は呼びません。
- Cloudflare 上の執筆サービス（`https://blog-writer.wagaya.org`）には、Wagaya ID でログインします。CLI はサービスのトークンを `BW_SERVICE_TOKEN` から読み、`BW_SERVICE_URL` に送ります。詳しくは [docs/adr/0014-wagaya-id-login.md](docs/adr/0014-wagaya-id-login.md) にあります。
- 手元の模擬環境のデータは `apps/web/.wrangler/` に残ります。Git には入りません。

- 完成した本文は「Markdown」か「はてな記法」でコピー・ダウンロードできます（はてなブログの「はてな記法モード」に貼る形。変換の決まりは [ADR 0016](docs/adr/0016-partial-revision.md)）。本文の表示でも「はてな記法」を選べます。最初に選ばれる形式と、はてな記法の細かい書き方（見出し・リストの記号のあとに空白を入れるか）は「設定」で決めます。

### 校正から好みを学ぶ（Phase 7）

執筆サービスで記事を「完成」にすると、その校正（AI の最初の本文と完成した本文、部分修正の指示、タイトルの変更）が学習用に記録されます。手元から取りに行きます（サービスから手元へは接続しません）。

```sh
export BW_SERVICE_URL=https://blog-writer.wagaya.org   # トークンは ~/.config/blog-writer/service-token（chmod 600）から読む
bw pull-feedback                          # 取り込む。何度実行しても重複しない
bw learn-feedback --provider gemini       # 好みの候補を読み取る
bw preferences                            # 候補の一覧（根拠の記事数、本人の指示か推定か、競合）
bw preference show pref_…                 # 根拠（直す前と後、指示）
bw preference approve pref_… [--text …]   # 承認（文面を直してもよい）。reject / disable / enable / edit も
bw preference scope pref_… --mode 1 --era 2022-2026   # 使う範囲（書き方のモード・時期）。all で外す
bw sync-preferences                       # 画面（学習成果物）で決めたことを反映し、候補を画面へ送る
```

承認した好みは、次に書き出す成果物に入ります。悪化しないかを確かめてから使います（手順は [docs/adr/0017-feedback-sync-and-preferences.md](docs/adr/0017-feedback-sync-and-preferences.md)）。記事を削除したり「学習に使う」を外したりすると、次の `pull-feedback` と `learn-feedback` で、その記事からの根拠が消えます。

#### 毎日自動で回す（Phase 9）

`bw cycle` は、取り込み → 好みの候補づくり（1 回 10 記事まで）→ 画面との同期を一度に行い、結果（件数と短いエラーだけ）をサービスに送ります。ダッシュボードの「学習との同期」に、最後に動いた日時と結果が出ます。2 日成功していなければ注意が出ます。

```sh
bw cycle --provider gemini                 # 一回だけ（--no-learn なら候補づくりをしない）
bw schedule install --url https://blog-writer.wagaya.org --at 05:30   # この Mac で毎日（launchd）
bw schedule status                         # 時刻とログの場所（~/Library/Logs/blog-writer/cycle.log）
bw schedule uninstall                      # やめる
```

自動で行うのは取り込みと候補づくりまでです。承認、成果物の書き出し・確認・切り替えは、これまでどおり本人が行います。API キーは `~/.zshrc` から読み、ジョブの設定ファイルにはキーもトークンも書きません。仕組みは [docs/adr/0019-scheduled-cycle.md](docs/adr/0019-scheduled-cycle.md)。

### 企画 → 構成 → 本文を段階ごとに書く

下書きは、段階ごとに本人が承認してから次へ進みます。ブラウザで執筆サービス（手元なら http://localhost:8787）を開くと、次の画面が使えます。
- 記事一覧：執筆中と完成した記事。いちばん上の欄にテーマを 1 行書くと、企画・構成・本文までまとめて作ります（メモも添えられます）。1 段階ずつ確かめるなら「企画から始める」、目的・読者・参考記事も決めるなら「＋ 新しい下書き」から始めます。
- 記事（下書き）：依頼・調査 → 企画 → 構成 → 本文・校正 → 完成を、段階ごとのページで進めます。
- 校正の記録：完成した記事の校正の負担と、その内訳。
- 学習ライブラリ：学習に使った過去記事を検索して、参考にする記事を選びます。
- 学習成果物：今使っている成果物と書き方のモード。
- 設定：書き出す形式と、はてな記法の書き方。

画面の内容は [docs/adr/0013-writing-service-screens.md](docs/adr/0013-writing-service-screens.md) にあります。画面を直しながら試すときは、`npm run dev` と並べて `npm run ui` を動かします。http://localhost:5173 で、保存するたびに画面が更新されます。

API を直接呼ぶ場合は次のとおりです。

| 操作 | API |
|---|---|
| 下書きを作る（このとき有効な成果物の版に固定。使う参考記事も返る） | `POST /api/drafts`（`theme`、`key_points`、`purpose`、`audience`、`target_length`、`options`） |
| 企画の候補を出す（既定で 3 案。`note` で要望、`candidates` で数） | `POST /api/drafts/ID/plan/generate` |
| 構成を出す（承認した企画から） | `POST /api/drafts/ID/outline/generate` |
| 本文を書く（承認した企画と構成から） | `POST /api/drafts/ID/body/generate` |
| 承認・却下・編集（編集は新しい版になる） | `POST /api/drafts/ID/versions/VID/approve`・`reject`・`edit` |
| 残りの段階をまとめて作る（企画 1 案 → 構成 → 本文を出してそのまま承認し、校正の手前で止まる） | `POST /api/drafts/ID/run` |
| 本文の段落を並べ替える（ブロック `[start, end)` を、ブロック `to` の前へ。新しい版になり、段落の ID は変わらない） | `POST /api/drafts/ID/versions/VID/move`（`start`、`end`、`to`） |
| 依頼を変える（それまでの版は「古い」になる） | `PUT /api/drafts/ID/brief` |
| 状態・各版・生成の記録を見る／削除する | `GET`／`DELETE /api/drafts/ID` |

- 承認していない段階からは次を作りません。まとめて作るときだけ、出た案をそのまま承認します（記録に自動の印が付きます。[docs/adr/0020-batch-generation.md](docs/adr/0020-batch-generation.md)）。上流を変えると下流は「古い」と表示され、消えも上書きもされません。詳しくは [docs/adr/0012-drafts-and-staged-generation.md](docs/adr/0012-drafts-and-staged-generation.md) にあります。
- LLM は Gemini を使います。手元で試すときは、`AUTH_MODE=local`・`GEMINI_API_KEY=…` を Git の外のファイルに書いて `npm run dev -- --env-file <そのファイル>` で渡すか、`.dev.vars` に `LLM_PROVIDER=fake` と書いて LLM を呼ばずに試します。Cloudflare では `wrangler secret put GEMINI_API_KEY` で置きます。
- **はてなブログに下書きとして送る**（ADR 0023）：完成にした記事を、本文の画面から、はてなブログの下書きに送れます。公開はしません。送り直すと同じ下書きを更新します。はてなブログで公開済みの記事は書き換えません。使うには、ブログの詳細設定にある AtomPub の API キーを使って、`wrangler secret put HATENA_ID`・`HATENA_BLOG_ID`（例：`example.hatenablog.com`）・`HATENA_API_KEY` を置きます。本文は設定の書式（Markdown／はてな記法）で送るので、ブログの編集モードと合わせてください。
- 生成のたびに、依頼・承認済みの企画と構成・参考記事の抜粋が Gemini に送られます。
- `options` は `use_profile`（文体プロファイルを使うか）、`mode`（書き方のモード）、`pinned`（`[[記事 ID, [観点]]]`、指定の参考記事）、`years`（`[から, まで]`、自動で選ぶ参考記事の年の範囲。`null` で全期間）です。
- 構成の章には `refs`（`[[記事 ID, [観点]]]`）で、その章の手本にする記事を付けられます。1 章 2 本、全体で 4 本までです。本文を書くとき、その記事を参考記事に加え、章ごとに示します。

### 本人の記事で追加学習を試す（Phase 8、ADR 0022）

学習用の記事から「依頼 → 本人の記事」の組を作り、手元のモデルを LoRA で追加学習して比べます。評価に使う記事（検証用と、`train-loo` の 20 件）は学習に入れません。

```sh
bw make-eval-tasks --provider gemini --source train-sft   # 学習用の残りの記事から依頼を作る
bw export-sft                                             # models/sft/<ID>/ に train.jsonl・valid.jsonl
```

mlx-lm（Apple Silicon）で学習して、同じ評価タスクを書かせる例です。mlx-lm はこのプロジェクトとは別の環境に入れます。

```sh
mlx_lm.lora --model <モデル> --train --data models/sft/<ID> --adapter-path models/lora/<名前> \
  --iters 80 --batch-size 1 --num-layers 16 --learning-rate 1e-5 --max-seq-length 6144 \
  --mask-prompt --grad-checkpoint
mlx_lm.server --model <モデル> --port 8080 &
bw baseline --provider local --model <モデル> --dataset <評価データ> --condition local_base
BW_LOCAL_ADAPTER=models/lora/<名前> bw baseline --provider local --model <モデル> \
  --dataset <評価データ> --condition local_sft
bw evaluate --dataset <評価データ>
```

- 会話テンプレートが、学習のときだけ答えの頭に何かを足すモデルがあります。たとえば Qwen3 は、空の `<think></think>` を足します。そのまま学習すると、使うときの形と食い違って出力が崩れます。学習の前に、答えが本文から始まるか確かめてください。Qwen3 では、テンプレートの `{%- if loop.last or (not loop.last and reasoning_content) %}` を `{%- if reasoning_content %}` に直したモデルの複製を使います。
- Ollama で動かすときは `BW_LOCAL_URL=http://127.0.0.1:11434/v1` にします。

### AI から使う（MCP）

執筆サービスの設定画面「AI との接続（MCP）」にある URL（`https://<サービスのホスト>/mcp`）を、Claude などのカスタムコネクタに加えます。接続するときに Wagaya ID でログインし、許可する範囲を選びます。

- 読む：過去記事を探す・読む、文体プロファイル、本人の文体で書くための指示（`get_writing_context`）、書いた文章の事実とリンクの確認（`analyze_draft`）、下書きの一覧。
- 下書きを見る（`get_draft`）：段階、依頼、版。本文は段落に番号を付けて返します。
- 作る・保存・承認（同意画面でチェックしたときだけ）：下書きの依頼の登録、直した版の保存、版の承認・却下。
- AI で生成・部分修正（同意画面でチェックしたときだけ。サービスの AI の利用料がかかり、24 時間で 30 回まで）：企画・構成・本文の生成（`generate_stage`）、本文の一部の書き直し（`revise_body`）。
- 完成・削除・タイトルの決定・評価は画面で行います。
- 接続は設定画面で取り消せます。詳しくは [ADR 0018](docs/adr/0018-mcp-server.md)。

## コマンド

| コマンド | 内容 |
|---|---|
| `bw import FILE` | はてなブログのエクスポート、WordPress・note のエクスポート（WXR）、Markdown ファイルのフォルダを取り込む（フォルダなら Markdown、WXR はファイルの中身で判断。`--format` で指定もできる。Markdown は `--url-pattern` で記事の URL） |
| `bw split` | 学習・検証・テストに分ける（一度決まった記事の分割は変わらない） |
| `bw make-eval-tasks` | 検証用の記事から執筆依頼を作る（本人の文章が 300 字未満の記事は使わない。`--min-chars` で変更。`--source train-loo` で学習用の記事から、`--source train-sft` で追加学習のデータ用に残りの学習用の記事から） |
| `bw baseline` | 通常の LLM で記事を生成する（`--condition` で条件に名前を付ける。例：ローカルのモデルを `local_base`） |
| `bw export-sft` | 追加学習のデータ（依頼 → 本人の記事）を `models/sft/` に書き出す（`train.jsonl`・`valid.jsonl`・`manifest.json`） |
| `bw extract` | 学習用の記事の文体の特徴を取る（`--llm` で LLM による文体分析も） |
| `bw cluster` | 学習用の記事を文体でクラスタに分け、LLM で名前を付ける（`--k` で数を指定、`--no-name` で名前なし） |
| `bw clusters` | クラスタの結果を表示する（既定は最新） |
| `bw build-profile` | 文体プロファイルを作る（有効な版があれば下書きになる。`--stats-only` で LLM なし） |
| `bw profile` | プロファイルを表示する（既定は有効なもの。`-v` で古い時期と根拠も） |
| `bw profiles` | プロファイルの版の一覧、比較の結果、状態の変化 |
| `bw derive-profile` | 今の版のルールを外す（`--drop`）・足す（`--add`）下書きを作る |
| `bw compare-profiles` | 下書きと有効な版を評価セットで比べる。悪化でなければ昇格待ちにする |
| `bw promote` | 昇格待ちの版を有効にする（悪化した版・古い比較は拒否） |
| `bw rollback` | 有効な版が置き換えた前の版に戻す |
| `bw eval-report` | 評価・採点・版の比較・最終判定の経過 |
| `bw release-check` | テスト用の記事で有効なプロファイルを最終判定する（読んだ回数を記録） |
| `bw embed` | 学習用の記事を埋め込む（意味検索用。新しい記事と本文が変わった記事だけ） |
| `bw search QUERY` | 学習用の記事をテーマで探す（`--search hybrid` で意味の近さも混ぜる） |
| `bw show` | 生成した記事の依頼・参考記事・プロファイルのルールと根拠記事・採点を表示する |
| `bw import-runs FILE` | `packages/writing-engine/run-stages.ts` が段階的に書いた評価タスクの結果を、条件 `staged` として取り込む（`bw evaluate` で比べる） |
| `bw similar` | 指定した記事に文体が近い記事を探す（テーマではなく書き方の近さ） |
| `bw write` | 自分の依頼から、自分の文体で記事を書く（`--pin`、`--mode`） |
| `bw generate` | 過去記事やプロファイルを使って評価用の依頼から記事を生成する（`--condition rag_only` / `profile_rag`） |
| `bw evaluate` | 生成文と原文の距離を測る（`--json` で詳細） |
| `bw judge` | 条件名を隠して LLM に採点させる（`--rounds` で回数、`--report-only` で集計だけ、`--human` で本人の回答を集計） |
| `bw blind-export` | 本人が条件名を伏せて比べるための HTML を書き出す |
| `bw blind-import` | ブラインド比較の回答 JSON を取り込んで集計する |
| `bw export` | 有効なプロファイルとコーパスを成果物として書き出す |
| `bw verify PATH` | 書き出した成果物を検証する |
| `bw deploy [PATH]` | 成果物を執筆サービスに送り、検証して staged にする（`--url` か `BW_SERVICE_URL`） |
| `bw remote list` / `activate ID` / `rollback` | 執筆サービス上の成果物の一覧、有効化、一つ前への切り戻し |
| `bw pull-feedback` | 執筆サービスで「完成」にした記事の校正を取り込む（再実行しても重複しない） |
| `bw learn-feedback` | 取り込んだ校正から、好みの候補を読み取る（今回限りの指示・事実の訂正・根拠のないものは除く） |
| `bw sync-preferences` | 画面（学習成果物）で決めた好みを手元に反映し、候補を画面へ送る |
| `bw cycle` | 取り込み → 好みの候補づくり → 画面との同期を一度に行い、結果をサービスに報告する |
| `bw schedule install\|uninstall\|status` | `bw cycle` をこの Mac で毎日動かす（launchd）、やめる、状態を見る |
| `bw preferences` / `bw preference show\|approve\|reject\|disable\|enable\|edit\|scope ID` | 好みの候補の一覧と、本人の判断。承認したものだけが次の `bw export` に入る。`scope --mode N --era 期間` で使う範囲を絞る |
| `bw compare-runs staged staged_pref` | 好みを入れた成果物で書いた文と今の文を、同じ評価タスクで比べる |
| `bw prompt-cases --out FILE` | 評価タスクで Python が組み立てるプロンプトを書き出す（生成ロジックの突き合わせ用） |
| `bw status` | 記事数、分割、評価データ、LLM の使用量、最近のジョブ |

## 設定（環境変数）

| 変数 | 既定値 | 内容 |
|---|---|---|
| `BW_DB` | `datasets/bw.sqlite` | データベースのパス |
| `BW_PROVIDER` | `fake` | `fake`（オフライン）／`gemini`／`anthropic`／`local`（手元の OpenAI 互換サーバー）／`record`（呼び出して保存）／`replay`（保存済みを再生） |
| `BW_MODEL` | `gemini-3.8-flash`（`anthropic` は `claude-opus-5-5`） | 使うモデル（例：`gemini-4-hydrogen`） |
| `BW_RECORD_PROVIDER` | `gemini` | `record`・`replay` で使う実際のプロバイダー |
| `BW_CASSETTES` | `datasets/cassettes` | `record`／`replay` の保存先 |
| `GEMINI_API_KEY` | なし | Gemini の API キー |
| `ANTHROPIC_API_KEY` | なし | `anthropic` の API キー（`pip install -e 'learning[anthropic]'` も必要） |
| `BW_EFFORT` | `medium` | `anthropic` の effort |
| `BW_LOCAL_URL` | `http://127.0.0.1:8080/v1` | `local` の宛先（mlx_lm.server、Ollama は `http://127.0.0.1:11434/v1`） |
| `BW_TEMPERATURE` | サーバーの既定 | `local` の温度 |
| `BW_LOCAL_ADAPTER` | なし | `local` で使う LoRA アダプターのフォルダ（mlx_lm.server に渡す） |
| `BW_SERVICE_URL` | なし | 執筆サービスの URL（`deploy`・`pull-feedback`・`cycle` など） |
| `BW_SERVICE_TOKEN` | なし | 執筆サービスのトークン。なければ `BW_SERVICE_TOKEN_FILE`（既定 `~/.config/blog-writer/service-token`、本人だけが読めること）から読む |

## データとプライバシー

- 記事本文、評価データ、生成結果、LLM の記録はすべて `datasets/` 以下のローカルファイルにだけ保存します。`datasets/`・`models/`・`evaluations/` は Git の管理外です。
- `--provider gemini` を使うと、記事本文（`make-eval-tasks` は検証用、`extract`・`cluster`・`build-profile`・`generate`・`write` は学習用の記事）と執筆依頼が Google の Gemini API に送られます。無料枠では、送った内容が Google の製品改善に使われることがあります。下書きなど公開していない文章を扱うときは、Gemini API の利用規約を確認してください。
- `--provider anthropic` も同じく、記事本文と執筆依頼が Anthropic の API に送られます。`--provider local` は手元のサーバーにだけ送ります。
- 執筆サービスで「はてなブログに送る」を押すと、完成した記事のタイトルと本文が、はてなブログに下書きとして送られます。押さないかぎり送りません。
- MCP で接続した AI には、許可した範囲で過去記事の本文と文体プロファイルが渡ります。AI 側の扱いはそのサービスの規約に従います。
- 記事の原文は書き換えずに保存します。再取り込みで本文が変わった場合も、前の版を残します。

## ドキュメント

| ファイル | 内容 |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | プロダクト仕様 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 開発計画（フェーズごとのタスクと完了条件） |
| [docs/development.md](docs/development.md) | 開発者向け：構成、テスト、データモデル |
| [docs/adr/](docs/adr/) | 技術選定の記録 |
| [docs/reports/](docs/reports/) | フェーズごとの報告 |
