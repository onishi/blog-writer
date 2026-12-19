import json
import shutil
from pathlib import Path

import pytest

from bw import corpus, importer, markdown_source, split
from bw.normalize import markdown_to_segments

SAMPLE = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "markdown-sample"


def articles(conn):
    rows = conn.execute(
        "SELECT external_id, title, url, published_at, status, tags, raw_format, segments,"
        " normalized_body FROM source_articles ORDER BY external_id"
    ).fetchall()
    return {r["external_id"]: r for r in rows}


def test_reads_the_folder_and_skips_what_is_not_an_article():
    names = [p.relative_to(SAMPLE).as_posix() for p in markdown_source.files(SAMPLE)]
    assert names == [
        "2023-04-01-spring-walk.md",
        "articles/morning-coffee.md",
        "plain-note.md",
        "posts/unfinished.md",
    ]


def test_front_matter_of_each_kind(conn):
    r = importer.import_markdown(
        conn, SAMPLE, name="sample", url_pattern="https://blog.example.com/{slug}"
    )
    assert (r.created, r.failed) == (4, [])
    a = articles(conn)

    zenn = a["md:articles/morning-coffee"]
    assert zenn["title"] == "朝のコーヒーを変えてみた"
    assert zenn["published_at"] == "2024-03-10T08:30:00"
    assert json.loads(zenn["tags"]) == ["coffee", "暮らし"]
    assert zenn["status"] == "publish" and zenn["raw_format"] == "markdown"
    assert zenn["url"] == "https://blog.example.com/morning-coffee"

    jekyll = a["md:2023-04-01-spring-walk"]
    assert jekyll["published_at"] == "2023-04-01T09:00:00+09:00"
    assert json.loads(jekyll["tags"]) == ["日記", "散歩"]

    hugo = a["md:memo-draft"]  # TOML, slug, draft
    assert (hugo["title"], hugo["status"]) == ("書きかけのメモ", "draft")
    assert hugo["published_at"] == "2024-05-01T10:00:00+09:00"

    plain = a["md:plain-note"]  # no front matter: the leading heading is the title
    assert plain["title"] == "見出しだけの記事"
    assert plain["published_at"] is None
    assert "見出しだけの記事" not in plain["normalized_body"]
    assert "あとで直す" not in plain["normalized_body"]


def test_only_the_authors_own_text_is_learned(conn):
    importer.import_markdown(conn, SAMPLE)
    zenn = articles(conn)["md:articles/morning-coffee"]
    kinds = [s["kind"] for s in json.loads(zenn["segments"])]
    assert {"embed", "table", "footnote", "heading", "paragraph"} <= set(kinds)
    body = zenn["normalized_body"]
    assert "この記事は、個人の感想です。" in body  # :::message text is the author's own
    assert "浅煎り" in body and "明るい" not in body  # the table is not
    assert "example.com" not in body and "ドリッパー" not in body
    assert "目安です" in body  # footnotes are own text, as in Hatena
    assert ":::" not in body and "[^1]" not in body
    spring = articles(conn)["md:2023-04-01-spring-walk"]
    assert [s["kind"] for s in json.loads(spring["segments"])] == [
        "paragraph",
        "embed",
        "paragraph",
    ]


def test_reimport_is_idempotent_and_a_change_keeps_the_id(conn, tmp_path):
    folder = tmp_path / "blog"
    shutil.copytree(SAMPLE, folder)
    importer.import_markdown(conn, folder)
    split.assign_splits(conn, ratios=(0.6, 0.2, 0.2))
    before = {
        r["external_id"]: (r["id"], r["split"])
        for r in conn.execute("SELECT * FROM source_articles")
    }
    again = importer.import_markdown(conn, folder)
    assert (again.created, again.updated, again.unchanged) == (0, 0, 4)

    f = folder / "plain-note.md"
    f.write_text(f.read_text(encoding="utf-8").replace("短い文", "長い文"), encoding="utf-8")
    changed = importer.import_markdown(conn, folder)
    assert (changed.created, changed.updated) == (0, 1)
    after = {
        r["external_id"]: (r["id"], r["split"])
        for r in conn.execute("SELECT * FROM source_articles")
    }
    assert after == before
    assert conn.execute("SELECT COUNT(*) FROM source_article_versions").fetchone()[0] == 1


def test_a_broken_file_is_listed_and_the_rest_imported(conn, tmp_path):
    folder = tmp_path / "blog"
    shutil.copytree(SAMPLE, folder)
    (folder / "broken.md").write_text(
        "---\ntitle: 日付が変\ndate: そのうち\n---\n\n本文\n", encoding="utf-8"
    )
    (folder / "copy.md").write_text(
        '+++\ntitle = "同じ slug"\nslug = "memo-draft"\n+++\n\n本文\n', encoding="utf-8"
    )
    r = importer.import_markdown(conn, folder)
    assert r.created == 4
    assert sorted(k for k, _ in r.failed) == ["broken.md", "posts/unfinished.md"]


def test_drafts_are_kept_but_not_learned_next_to_another_source(loaded):
    before = len(corpus.learning_articles(loaded))
    importer.import_markdown(loaded, SAMPLE)
    split.assign_splits(loaded, ratios=(0.6, 0.2, 0.2))
    titles = {a["title"] for a in corpus.learning_articles(loaded)}
    assert "書きかけのメモ" not in titles
    draft = loaded.execute("SELECT status FROM source_articles WHERE title = '書きかけのメモ'")
    assert draft.fetchone()["status"] == "draft"
    assert len(corpus.learning_articles(loaded)) >= before
    assert (
        loaded.execute("SELECT COUNT(DISTINCT source_id) FROM source_articles").fetchone()[0] == 2
    )


def test_not_a_folder(conn, tmp_path):
    with pytest.raises(ValueError):
        importer.import_markdown(conn, tmp_path / "missing")


def test_markdown_embeds_tables_and_footnotes():
    md = "本文[^a]。\n\n![](x.png)\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[^a]: 注。\n"
    assert [s["kind"] for s in markdown_to_segments(md)] == [
        "paragraph",
        "embed",
        "table",
        "footnote",
    ]
    assert markdown_to_segments(md)[0]["text"] == "本文。"
