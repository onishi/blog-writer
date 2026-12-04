from pathlib import Path

import pytest

from pwe import db, importer, split

FIXTURE = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "hatena-sample.txt"
BLOG = "https://sample.example.com"


@pytest.fixture
def conn():
    c = db.connect(":memory:")
    yield c
    c.close()


@pytest.fixture
def loaded(conn):
    importer.import_hatena(conn, FIXTURE, blog_url=BLOG)
    split.assign_splits(conn, ratios=(0.6, 0.2, 0.2))
    return conn
