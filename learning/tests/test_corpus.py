import pytest

from pwe.corpus import HeldOutAccessError, held_out_articles, learning_articles


def test_learning_articles_are_train_only(loaded):
    rows = learning_articles(loaded)
    assert rows and {r["split"] for r in rows} == {"train"}
    assert {r["status"] for r in rows} == {"publish"}


def test_test_split_needs_explicit_permission(loaded):
    with pytest.raises(HeldOutAccessError):
        held_out_articles(loaded, "test", purpose="tuning")
    rows = held_out_articles(loaded, "test", purpose="release-check", allow_test=True)
    assert rows and {r["split"] for r in rows} == {"test"}
    logged = loaded.execute(
        "SELECT COUNT(*) FROM learning_jobs WHERE type = 'test_split_access'"
    ).fetchone()[0]
    assert logged == 1


def test_train_is_not_held_out(loaded):
    with pytest.raises(ValueError):
        held_out_articles(loaded, "train", purpose="x")
