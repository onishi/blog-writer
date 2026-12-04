"""Generate a fictional Hatena Blog export (MT format) for tests.

All content is made up. Run from the repo root:

    python3 tests/fixtures/make_hatena_fixture.py > tests/fixtures/hatena-sample.txt

The output is deterministic. It contains the cases the importer must handle: quotes,
code, embeds, an image, a footnote, a repeated footer, a near-duplicate repost, a draft,
an entry without BASENAME, and both polite and plain sentence styles.
"""

from __future__ import annotations

import random

FOOTER = (
    "<p>この記事が参考になったら、はてなブックマークで教えてもらえると励みになります。</p>\n"
    "<p>それでは、また次の記事で。</p>"
)

TOPICS = [
    ("近所のパン屋", "日記", "散歩の途中で見つけた小さなパン屋に、三週間通ってみた"),
    ("朝の読書", "読書", "出勤前の二十分だけ本を読む習慣を半年続けた"),
    ("自作キーボード", "ガジェット", "はんだ付けが苦手なまま自作キーボードを組み立てた"),
    ("ぬか漬け", "料理", "ぬか床を育て始めて、毎日かき混ぜるのが楽しみになった"),
    ("自転車通勤", "日記", "電車をやめて片道八キロを自転車で通うようにした"),
    ("家計簿アプリ", "暮らし", "三つの家計簿アプリを比べて、結局紙のノートに戻った"),
    ("夜の散歩", "日記", "眠れない夜に近所を一周する散歩を始めた"),
    ("古いカメラ", "写真", "フリマで買った古いフィルムカメラで一本撮り切った"),
    ("ベランダ菜園", "暮らし", "ベランダのプランターでミニトマトを育てた"),
    ("勉強会", "仕事", "社内で小さな勉強会を月一回開くようになった"),
    ("Pythonの型ヒント", "プログラミング", "小さなスクリプトに型ヒントを付けてみた"),
    ("SQLiteの使い道", "プログラミング", "個人用のメモをSQLiteにまとめた"),
    ("引っ越し", "暮らし", "五年住んだ部屋から、駅から遠い部屋に引っ越した"),
    ("図書館", "読書", "地元の図書館の予約システムを使い倒している"),
    ("ラジオ体操", "健康", "在宅勤務の昼休みにラジオ体操をするようになった"),
    ("コーヒーの淹れ方", "料理", "ハンドドリップの湯温を変えて飲み比べた"),
    ("登山", "旅", "初めて標高千メートルを超える山に登った"),
    ("キャンプ", "旅", "道具を最小限にしてソロキャンプに行った"),
    ("手帳", "暮らし", "デジタルの予定表と紙の手帳を併用している"),
    ("映画館", "映画", "平日の朝一番の回で映画を観るのが好きになった"),
    ("写経", "プログラミング", "昔の入門書のコードを一行ずつ打ち直した"),
    ("料理の作り置き", "料理", "日曜日に一週間分の作り置きをするようになった"),
    ("断捨離", "暮らし", "クローゼットの服を半分に減らした"),
    ("ポッドキャスト", "日記", "通勤中に聞くポッドキャストを入れ替えた"),
    ("将棋", "趣味", "子どもの頃にやめた将棋をアプリで再開した"),
    ("銭湯", "日記", "近所の銭湯の回数券を買った"),
    ("英語学習", "勉強", "毎日十五分の英語の音読を続けている"),
    ("年末の振り返り", "日記", "一年の出来事を月ごとに書き出してみた"),
    ("模様替え", "暮らし", "机の向きを変えただけで作業がはかどるようになった"),
    ("フリマアプリ", "暮らし", "使わなくなった本をフリマアプリで売った"),
    ("梅仕事", "料理", "初めて梅シロップを漬けた"),
    ("ランニング", "健康", "週三回、五キロのランニングを続けた"),
    ("ゲーム実況", "趣味", "友人とオンラインでボードゲームを遊んだ"),
    ("文房具", "ガジェット", "三色ボールペンの使い分けを決めた"),
]

POLITE = [
    "最初はうまくいくか不安でした。",
    "やってみると、思っていたよりずっと簡単でした。",
    "毎日少しずつ続けることにしました。",
    "ここが一番の発見だったと思います。",
    "正直に言うと、三日目で一度やめかけました。",
    "それでも続けられたのは、記録をつけていたからです。",
    "同じように迷っている人の参考になればうれしいです。",
    "次はもう少し工夫してみるつもりです。",
]
PLAIN = [
    "最初はうまくいくか不安だった。",
    "やってみると、思っていたよりずっと簡単だった。",
    "毎日少しずつ続けることにした。",
    "ここが一番の発見だったと思う。",
    "正直に言うと、三日目で一度やめかけた。",
    "それでも続けられたのは、記録をつけていたからだ。",
    "同じように迷っている人の参考になればいい。",
    "次はもう少し工夫してみるつもりだ。",
]
HEADINGS = ["きっかけ", "やってみたこと", "うまくいかなかったこと", "わかったこと", "これから"]


def body_for(i: int, topic: str, summary: str, rng: random.Random) -> str:
    style = POLITE if i % 3 else PLAIN
    parts = [f"<p>{summary}{'ので、その記録です。' if style is POLITE else 'ので、その記録。'}</p>"]
    for h in rng.sample(HEADINGS, k=rng.randint(2, 4)):
        parts.append(f"<h3>{h}</h3>")
        for _ in range(rng.randint(1, 3)):
            sents = rng.sample(style, k=rng.randint(2, 4))
            parts.append("<p>" + f"{topic}のこと。" + "".join(sents) + "</p>")
    if i % 5 == 0:
        parts.append(
            "<blockquote><p>継続は力なり、とよく言われるけれど、続ける仕組みのほうが大事だ。"
            "</p><cite>架空の本より</cite></blockquote>"
        )
        parts.append("<p>引用した一文に、自分なりの答えを出せた気がする。</p>")
    if i % 7 == 0:
        parts.append(
            '<pre class="code lang-python" data-lang="python">def hello():\n'
            '    print("こんにちは")\n</pre>'
        )
    if i % 6 == 0:
        parts.append(
            '<iframe src="https://example.com/embed/12345" width="560" height="315"></iframe>'
        )
        parts.append(
            '<p><span itemscope itemtype="http://schema.org/Photograph" class="hatena-fotolife">'
            '<img src="https://example.com/images/sample.jpg" alt="写真" /></span></p>'
        )
    if i % 8 == 0:
        parts.append('<p>だいたい二週間で慣れた<a href="#f-1">*1</a>。</p>')
        parts.append('<div class="footnote"><p class="footnote">*1：個人差があると思う。</p></div>')
    parts.append(FOOTER)
    return "\n".join(parts)


def entry(title, basename, status, date, categories, body) -> str:
    lines = ["AUTHOR: sample-writer", f"TITLE: {title}"]
    if basename:
        lines.append(f"BASENAME: {basename}")
    lines += [f"STATUS: {status}", "ALLOW COMMENTS: 1", "CONVERT BREAKS: 0", f"DATE: {date}"]
    lines += [f"CATEGORY: {c}" for c in categories]
    lines += [
        "-----",
        "BODY:",
        body,
        "-----",
        "EXTENDED BODY:",
        "",
        "-----",
        "EXCERPT:",
        "",
        "-----",
        "KEYWORDS:",
        "",
        "-----",
        "",
        "--------",
    ]
    return "\n".join(lines)


def main() -> None:
    rng = random.Random(42)
    out = []
    for i, (topic, cat, summary) in enumerate(TOPICS):
        year = 2016 + i // 5
        month = (i % 12) + 1
        day = (i * 7) % 27 + 1
        date = f"{month:02d}/{day:02d}/{year} 21:{i % 60:02d}:00"
        basename = f"{year}/{month:02d}/{day:02d}/21{i:02d}00"
        if i == 9:
            basename = None  # entry without BASENAME
        status = "Draft" if i == 13 else "Publish"
        out.append(
            entry(f"{topic}の話", basename, status, date, [cat], body_for(i, topic, summary, rng))
        )
    # near-duplicate: a repost of entry 2 with a short note added
    topic, cat, summary = TOPICS[2]
    rng2 = random.Random(42)
    for j in range(3):  # replay the RNG to reproduce entry 2's body
        body2 = body_for(j, TOPICS[j][0], TOPICS[j][2], rng2)
    repost = "<p>（再掲です。少しだけ書き足しました。）</p>\n" + body2
    out.append(
        entry(
            f"{topic}の話（再掲）",
            "2024/01/05/210000",
            "Publish",
            "01/05/2024 21:00:00",
            [cat],
            repost,
        )
    )
    print("\n".join(out))


if __name__ == "__main__":
    main()
