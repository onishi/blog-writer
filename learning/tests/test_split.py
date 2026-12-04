import pytest
from conftest import BLOG, FIXTURE

from pwe import importer, split


def test_near_duplicate_repost_shares_group_and_split(loaded):
    rows = loaded.execute(
        "SELECT near_dup_group, split FROM source_articles WHERE title LIKE '自作キーボードの話%'"
    ).fetchall()
    assert len(rows) == 2
    assert rows[0]["near_dup_group"] == rows[1]["near_dup_group"]
    assert rows[0]["split"] == rows[1]["split"]


def test_unrelated_articles_are_not_grouped(loaded):
    groups = loaded.execute(
        "SELECT COUNT(DISTINCT near_dup_group), COUNT(*) FROM source_articles"
    ).fetchone()
    assert tuple(groups) == (34, 35)


def test_all_splits_present(loaded):
    counts = dict(loaded.execute("SELECT split, COUNT(*) FROM source_articles GROUP BY 1"))
    assert set(counts) == {"train", "validation", "test"}


def test_new_articles_do_not_move_existing(loaded, tmp_path):
    before = dict(loaded.execute("SELECT id, split FROM source_articles"))
    extra = (
        FIXTURE.read_text(encoding="utf-8")
        + "\n"
        + "\n".join(
            [
                "TITLE: 追加の記事",
                "BASENAME: 2025/01/01/000000",
                "STATUS: Publish",
                "DATE: 01/01/2025 00:00:00",
                "-----",
                "BODY:",
                "<p>まったく新しい内容の記事を追加しました。ここには他と重ならない文章を書いておきます。</p>",
                "-----",
                "--------",
            ]
        )
    )
    path = tmp_path / "export.txt"
    path.write_text(extra, encoding="utf-8")
    importer.import_hatena(loaded, path, blog_url=BLOG)
    result = split.assign_splits(loaded)
    assert result.assigned == 1
    after = dict(loaded.execute("SELECT id, split FROM source_articles"))
    assert {k: after[k] for k in before} == before


def test_split_config_cannot_change(loaded):
    with pytest.raises(ValueError, match="already fixed"):
        split.assign_splits(loaded, ratios=(0.9, 0.05, 0.05))
    split.assign_splits(loaded, ratios=(0.6, 0.2, 0.2))  # same config is fine


def test_bucket_is_deterministic():
    assert split.bucket(1, "g", (0.9, 0.05, 0.05)) == split.bucket(1, "g", (0.9, 0.05, 0.05))


def test_signature_similarity():
    a = "今日は近所のパン屋に行った。クロワッサンがおいしかった。また行きたい。" * 3
    b = a + "追記：翌週も行った。"
    c = "まったく関係のない文章で、プログラミングの話をしている。型ヒントは便利だ。" * 3
    assert split.similarity(split.signature(a), split.signature(b)) >= 0.7
    assert split.similarity(split.signature(a), split.signature(c)) < 0.3
