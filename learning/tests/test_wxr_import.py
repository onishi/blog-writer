import json
import shutil
from pathlib import Path

import pytest

from bw import cli, corpus, importer, split, wxr_source

SAMPLE = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "wxr-sample.xml"
HATENA = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "hatena-sample.txt"


def articles(conn):
    rows = conn.execute(
        "SELECT external_id, title, url, published_at, status, tags, raw_format, segments,"
        " normalized_body FROM source_articles ORDER BY external_id"
    ).fetchall()
    return {r["external_id"]: r for r in rows}


def test_reads_posts_and_skips_the_rest(conn):
    r = importer.import_wxr(conn, SAMPLE, blog_url="https://blog.example.com")
    assert (r.created, r.failed) == (5, [])
    a = articles(conn)
    # pages, attachments and trash are not articles
    assert set(a) == {
        "wp:101",
        "wp:42",
        "wp:150",
        "wp:120",
        "wp:https://note.example.com/n/n0123abcd",
    }

    post = a["wp:101"]
    assert post["title"] == "雨の日の図書館"
    assert post["url"] == "https://blog.example.com/2024/06/rainy-library/"
    assert post["published_at"] == "2024-06-15T10:00:00"
    assert json.loads(post["tags"]) == ["日記", "本", "雨"]
    assert (post["status"], post["raw_format"]) == ("publish", "html")

    assert json.loads(a["wp:42"]["tags"]) == []  # "未分類" is not a tag
    assert (a["wp:150"]["status"], a["wp:150"]["published_at"]) == ("draft", None)
    assert a["wp:120"]["status"] == "draft"  # private
    note = a["wp:https://note.example.com/n/n0123abcd"]  # no post_id, no post_type
    assert (note["status"], note["published_at"]) == ("publish", "2024-04-02T12:00:00+09:00")


def test_only_the_authors_own_text_is_learned(conn):
    importer.import_wxr(conn, SAMPLE)
    a = articles(conn)
    kinds = [s["kind"] for s in json.loads(a["wp:101"]["segments"])]
    assert kinds == ["paragraph", "heading", "paragraph", "embed", "embed", "quote", "paragraph"]
    body = a["wp:101"]["normalized_body"]
    assert "雨の日は図書館" in body and "帰りには雨が上がっていた" in body
    assert "持ち運べる夢" not in body and "youtube" not in body and "wp:paragraph" not in body

    # the classic editor keeps paragraphs as blank-line-separated text without <p>
    classic = [s["text"] for s in json.loads(a["wp:42"]["segments"])]
    assert len(classic) == 3 and classic[2] == "しばらくは遠回りして帰ろうと思う。"


def test_reimport_is_idempotent_and_drafts_are_never_learned(conn):
    importer.import_wxr(conn, SAMPLE)
    again = importer.import_wxr(conn, SAMPLE)
    assert (again.created, again.updated, again.unchanged) == (0, 0, 5)

    split.assign_splits(conn, seed=1)
    learned = {r["external_id"] for r in corpus.learning_articles(conn)}
    assert "wp:150" not in learned and "wp:120" not in learned


def test_a_changed_post_keeps_its_id_and_the_old_text(conn, tmp_path):
    importer.import_wxr(conn, SAMPLE, name="mine")
    before = conn.execute("SELECT id FROM source_articles WHERE external_id = 'wp:42'").fetchone()
    edited = tmp_path / "export.xml"
    edited.write_text(
        SAMPLE.read_text(encoding="utf-8").replace("とうとう買い替えた", "ついに買い替えた"),
        encoding="utf-8",
    )
    r = importer.import_wxr(conn, edited, name="mine")
    assert (r.updated, r.unchanged) == (1, 4)
    after = conn.execute("SELECT id FROM source_articles WHERE external_id = 'wp:42'").fetchone()
    assert after["id"] == before["id"]
    old = conn.execute(
        "SELECT raw_body FROM source_article_versions WHERE article_id = ?", (after["id"],)
    ).fetchone()
    assert "とうとう" in old["raw_body"]


def test_a_bad_date_fails_one_post_and_the_rest_go_on(conn, tmp_path):
    bad = tmp_path / "export.xml"
    bad.write_text(
        SAMPLE.read_text(encoding="utf-8").replace("2019-09-01 20:30:00", "yesterday"),
        encoding="utf-8",
    )
    r = importer.import_wxr(conn, bad)
    assert r.created == 4
    assert [k for k, _ in r.failed] == ["42"]


@pytest.mark.parametrize(
    "text",
    [
        '<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "x">]><rss><channel/></rss>',
        "<rss><channel><item>",
        "<feed><entry/></feed>",
    ],
)
def test_refuses_what_is_not_a_plain_export(conn, tmp_path, text):
    f = tmp_path / "export.xml"
    f.write_text(text, encoding="utf-8")
    with pytest.raises(wxr_source.ParseError):
        importer.import_wxr(conn, f)


def test_the_cli_tells_the_formats_apart(tmp_path, capsys):
    db_path = tmp_path / "bw.db"
    assert wxr_source.looks_like_wxr(SAMPLE) and not wxr_source.looks_like_wxr(HATENA)
    assert cli.main(["--db", str(db_path), "import", str(SAMPLE)]) == 0
    assert json.loads(capsys.readouterr().out)["created"] == 5
    copy = tmp_path / "hatena.txt"
    shutil.copy(HATENA, copy)
    assert cli.main(["--db", str(db_path), "import", str(copy)]) == 0
    assert json.loads(capsys.readouterr().out)["created"] > 0
    with pytest.raises(SystemExit):
        cli.main(["--db", str(db_path), "import", str(SAMPLE), "--url-pattern", "x/{slug}"])
