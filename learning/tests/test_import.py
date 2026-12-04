import json

from conftest import BLOG, FIXTURE

from bw import db, importer, split


def snapshot(conn):
    return conn.execute(
        "SELECT id, raw_hash, body_hash, split FROM source_articles ORDER BY id"
    ).fetchall()


def test_reimport_is_idempotent(loaded):
    before = [tuple(r) for r in snapshot(loaded)]
    result = importer.import_hatena(loaded, FIXTURE, blog_url=BLOG)
    assert (result.created, result.updated, result.unchanged) == (0, 0, 35)
    assert [tuple(r) for r in snapshot(loaded)] == before


def test_ids_are_reproducible_across_databases(loaded):
    other = db.connect(":memory:")
    importer.import_hatena(other, FIXTURE, blog_url=BLOG)
    split.assign_splits(other, ratios=(0.6, 0.2, 0.2))
    assert [tuple(r) for r in snapshot(other)] == [tuple(r) for r in snapshot(loaded)]


def test_changed_entry_keeps_id_and_split_and_history(loaded, tmp_path):
    text = FIXTURE.read_text(encoding="utf-8")
    changed = text.replace("散歩の途中で見つけた", "雨の日に見つけた", 1)
    path = tmp_path / "export.txt"
    path.write_text(changed, encoding="utf-8")
    old = loaded.execute(
        "SELECT id, split, raw_body FROM source_articles WHERE external_id = '2016/01/01/210000'"
    ).fetchone()
    result = importer.import_hatena(loaded, path, blog_url=BLOG)
    assert result.updated == 1 and result.created == 0
    new = loaded.execute(
        "SELECT id, split, normalized_body FROM source_articles WHERE id = ?", (old["id"],)
    ).fetchone()
    assert new["split"] == old["split"]
    assert "雨の日に見つけた" in new["normalized_body"]
    versions = loaded.execute(
        "SELECT raw_body FROM source_article_versions WHERE article_id = ?", (old["id"],)
    ).fetchall()
    assert [v["raw_body"] for v in versions] == [old["raw_body"]]


def test_footer_and_quote_excluded_from_normalized_body(loaded):
    rows = loaded.execute("SELECT normalized_body, segments FROM source_articles").fetchall()
    for r in rows:
        assert "はてなブックマークで教えて" not in r["normalized_body"]
        assert "継続は力なり" not in r["normalized_body"]
        assert 'print("こんにちは")' not in r["normalized_body"]
    kinds = {s["kind"] for r in rows for s in json.loads(r["segments"])}
    assert {"footer", "quote", "code", "embed", "footnote"} <= kinds


def test_draft_is_kept_but_not_learned(loaded):
    draft = loaded.execute("SELECT id FROM source_articles WHERE status = 'draft'").fetchone()
    assert draft is not None
    assert (
        loaded.execute("SELECT 1 FROM learning_articles WHERE id = ?", (draft["id"],)).fetchone()
        is None
    )


def test_migrations_rerun_is_noop(conn):
    assert db.migrate(conn) == []


def test_empty_bodies_are_not_exact_duplicates(conn, tmp_path):
    entries = []
    for i in range(3):
        entries += [
            f"TITLE: 写真{i}",
            f"BASENAME: 2020/01/0{i + 1}/0",
            "STATUS: Publish",
            f"DATE: 01/0{i + 1}/2020 00:00:00",
            "-----",
            "BODY:",
            '<p><img src="https://example.com/p.jpg" /></p>',
            "-----",
            "--------",
        ]
    path = tmp_path / "export.txt"
    path.write_text("\n".join(entries), encoding="utf-8")
    assert importer.import_hatena(conn, path).exact_duplicates == []


def test_normalizer_upgrade_renormalizes_on_reimport(loaded):
    loaded.execute("UPDATE source_articles SET normalizer_version = 'old', normalized_body = ''")
    loaded.commit()
    result = importer.import_hatena(loaded, FIXTURE, blog_url=BLOG)
    assert result.unchanged == 35
    stale = loaded.execute(
        "SELECT COUNT(*) FROM source_articles WHERE normalizer_version != ?",
        (importer.NORMALIZER_VERSION,),
    ).fetchone()[0]
    assert stale == 0
    assert (
        loaded.execute(
            "SELECT COUNT(*) FROM source_articles WHERE normalized_body = ''"
        ).fetchone()[0]
        == 0
    )
