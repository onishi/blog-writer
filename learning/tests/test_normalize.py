from bw.normalize import (
    apply_footers,
    detect_footers,
    html_to_segments,
    markdown_to_segments,
    own_text,
)


def kinds(segments):
    return [s["kind"] for s in segments]


def test_html_kinds_and_heading_path():
    html = (
        "<p>導入。</p><h3>見出しA</h3><p>本文１。</p>"
        "<blockquote><p>他人の言葉。</p></blockquote>"
        '<pre class="code">x = 1\n</pre>'
        '<iframe src="https://example.com"></iframe>'
        "<ul><li>項目1</li><li>項目2</li></ul>"
        '<div class="footnote"><p>*1：注</p></div>'
        '<div class="hatena-asin-detail"><p>商品</p></div>'
    )
    segs = html_to_segments(html)
    assert kinds(segs) == [
        "paragraph",
        "heading",
        "paragraph",
        "quote",
        "code",
        "embed",
        "list",
        "list",
        "footnote",
        "embed",
    ]
    assert segs[5]["src"] == "https://example.com"
    assert segs[2]["heading_path"] == ["見出しA"]
    # quotes, code and embeds never reach the author's own text
    body = own_text(segs)
    assert "他人の言葉" not in body and "x = 1" not in body and "商品" not in body
    assert "本文１" in body  # full-width characters are kept as written


def test_br_paragraphs():
    segs = html_to_segments("一行目<br>二行目<br><br>次の段落")
    assert [s["text"] for s in segs] == ["一行目\n二行目", "次の段落"]


def test_nested_quote_is_one_segment():
    segs = html_to_segments("<blockquote><blockquote>a</blockquote>b</blockquote><p>c</p>")
    assert kinds(segs) == ["quote", "paragraph"]


def test_markdown_segments():
    md = (
        "# タイトル\n\n本文の**強調**と[リンク](http://x)。\n\n> 引用\n\n```\ncode\n```\n\n- 項目\n"
    )
    segs = markdown_to_segments(md)
    assert kinds(segs) == ["heading", "paragraph", "quote", "code", "list"]
    assert segs[1]["text"] == "本文の強調とリンク。"


def test_footer_detection_is_idempotent():
    tail = "<p>読んでくれてありがとう。</p>"
    articles = [html_to_segments(f"<p>本文{i}。</p>{tail}") for i in range(5)]
    keys = detect_footers(articles)
    marked = [apply_footers(a, keys, []) for a in articles]
    assert all(kinds(m) == ["paragraph", "footer"] for m in marked)
    again = [apply_footers(m, keys, []) for m in marked]
    assert again == marked
    # a phrase seen in only two of five articles is not a footer
    assert detect_footers(articles[:2] + [html_to_segments("<p>x</p>")] * 3) == {"x"}


def test_footer_pattern():
    segs = html_to_segments("<p>本文。</p><p>PR: 広告です</p>")
    assert kinds(apply_footers(segs, set(), [r"^PR:"])) == ["paragraph", "footer"]


def test_url_only_paragraph_is_a_link():
    segs = html_to_segments(
        "<p>https://example.com/a</p><p>詳しくは https://example.com を見て。</p>"
    )
    assert kinds(segs) == ["link", "paragraph"]
    assert kinds(markdown_to_segments("https://example.com/x\n\n本文")) == ["link", "paragraph"]
