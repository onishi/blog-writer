# 0021. Markdown フォルダからの取り込み

- 状態：採用
- 日付：2026-12-19
- フェーズ：9

## 背景

- 取り込みは、はてなブログのエクスポート（ADR 0005）だけだった。ROADMAP Phase 9 の「他ブログ対応（取り込みのアダプタ化）」が残っていた。
- Zenn・Qiita（CLI）・Hugo・Jekyll・Obsidian など、多くの書き手は記事を front matter 付きの Markdown ファイルで持っている。形式が単純で、一つの読み取りで広く使える。
- WordPress・note のエクスポート（WXR）は、必要になったら次に作る（2026-12-21 に作った。下の「WXR」）。

## 決定

### アダプタと共通部分

- 取り込みを「読み取り」と「保存」に分けた。読み取りは形式ごとのアダプタ（`import_hatena`、`import_markdown`）で、記事を共通の形（`Entry`：ID、タイトル、URL、日時、公開か下書きか、タグ、本文、本文の形式）にする。保存・重複排除・版の履歴・フッター検出・再正規化は `import_entries` が共通で行う。冪等性と「変わったら前の原文を残し、ID と分割は変えない」は ADR 0005 のまま。
- 本文の形式は `raw_format`（`html`／`markdown`）に残し、再正規化はそれに合わせて HTML か Markdown の分割器を使う。
- 取り込み元（`sources`）は形式ごとに別。`type` は `hatena-mt`／`markdown`。分割・近似重複・学習は取り込み元をまたいで行う（同じ記事を両方に載せていれば、近似重複として同じ分割に入る）。

### Markdown フォルダの読み取り（`bw/markdown_source.py`）

- フォルダの下の `.md`／`.markdown` が 1 ファイル 1 記事。隠しファイル・隠しフォルダ・`node_modules`・`_` で始まるファイル・README は読まない。
- front matter は YAML（`---`）と TOML（`+++`）の、ブログで使う単純な形だけを読む（値、`[a, b]`、`- 項目` の並び）。YAML ライブラリには頼らない（依存を増やさない）。
- タイトル：`title`、なければ先頭の `# 見出し`（本文からは外す。はてなのエクスポートと同じく、タイトルは本文に入れない）、なければファイル名。
- 日時：`date`・`published_at`・`pubDate`・`created_at` など。なければ Jekyll 式のファイル名の日付。読めない日付はその記事の失敗として一覧に出し、残りは取り込む。
- 下書き：`draft: true`、`published: false`（Zenn・Hugo）、`private: true`（Qiita の限定共有）。下書きは保存するが学習には使わない（ADR 0005 と同じ）。
- ID：`slug` があればそれ、なければフォルダ内のパス（拡張子なし）。ファイルを移すと別の記事になるので、移すなら `slug` を付ける。同じ ID が二つあれば、あとのほうを失敗にする。
- URL：front matter の `url`／`permalink`（http(s) のとき）、なければ `--url-pattern`（`{slug}`・`{path}`）。

### Markdown の正規化（`norm-3`）

- HTML と同じ種類で区別する：画像だけの行・Zenn の `@[tweet](…)`・Hugo のショートコード・`<iframe>` などの HTML ブロックは埋め込み、表は表、`[^1]: …` は脚注（はてなと同じく本人の文章）。HTML コメントは捨てる。
- Zenn・Qiita の `:::message` などは囲みの行だけ捨て、中の文は本人の文章として残す。
- 生成した下書きの評価も同じ分割器を使う。正規化器の版を `norm-3` に上げた。はてなの記事（HTML）の結果は変わらないが、次の取り込みで再正規化される。

### WXR（WordPress・note のエクスポート、2026-12-21）

- `bw/wxr_source.py`、`import_wxr`。取り込み元の `type` は `wxr`、本文は `html` として既存の HTML の分割器を通す。
- 標準ライブラリの XML 読み取り器（`xml.etree`）を使う。DOCTYPE・ENTITY を含むファイルは読まずに拒否する（エクスポートには無く、エンティティ展開の攻撃の入り口になるため）。壊れた XML はファイル全体の失敗にする。
- 名前空間は `wordpress.org/export/` を含むかで見る（WXR 1.0〜1.2 を同じに読む）。
- 記事にするのは `wp:post_type` が `post`（または書かれていない。note の書き出しには無いことがある）の項目だけ。固定ページ・添付・メニューは読まない。`trash`・`auto-draft`・`inherit` も読まない。
- 公開状態：`publish` は公開、`draft`・`pending`・`private`・`future` は下書き（学習に使わない）。
- ID：`wp:` ＋ `wp:post_id`、なければ `guid`、なければリンク。日時：`wp:post_date`（書かれたままの現地時刻）、`0000-00-00` なら日時なし（そのときの `pubDate` は −0001 年のダミー値）、`wp:post_date` が無ければ `pubDate`。
- タグ：`category`（カテゴリー）と `post_tag`（タグ）。「未分類」「Uncategorized」は外す。
- 本文：`content:encoded`。クラシックエディタは `<p>` を付けず空行で段落を分けるが、HTML の分割器はもともと空行で段落を分ける。ブロックエディタの `<!-- wp:… -->` は HTML のコメントとして捨てられる。画像・埋め込みは `figure` として埋め込みになる。
- `bw import` の `--format auto` は、ファイルの先頭に `wordpress.org/export/` があれば WXR、なければはてなとして読む。
- 実際の WordPress・note のエクスポートではまだ試していない（サンプルは架空）。

## 理由

- 本文を HTML に変換してから既存の分割器に通す案もあったが、Markdown の変換器が依存に加わり、元の書き方（表・埋め込み）の区別が変換器任せになる。生成した下書きの評価にはもともと Markdown の分割器を使っていたので、それを広げた。

## 影響・見直す条件

- 実際の Zenn・Hugo などのリポジトリではまだ試していない（サンプルは架空）。front matter の読めない書き方が出たら足す。
- 執筆サービスの記事 URL は取り込み元の URL をそのまま使う。`--url-pattern` を付けないと、Markdown の記事は URL なしになる。
