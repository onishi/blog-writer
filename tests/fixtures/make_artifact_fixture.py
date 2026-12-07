"""Write two small artifacts from the fictional fixture blog, for the Workers tests.

    learning/.venv/bin/python tests/fixtures/make_artifact_fixture.py

apps/web tests register, activate and roll back between them, so there are two: the second
from a profile built again. Rule ids are random, so running this again makes new artifact
ids; that is fine, the tests read whatever is in tests/fixtures/artifacts/.
"""

import shutil
from pathlib import Path

from bw import artifact, cluster, db, importer, llm, profile, split, style

HERE = Path(__file__).resolve().parent
OUT = HERE / "artifacts"


def main() -> None:
    shutil.rmtree(OUT, ignore_errors=True)
    conn = db.connect(":memory:")
    importer.import_hatena(conn, HERE / "hatena-sample.txt", blog_url="https://sample.example.com")
    split.assign_splits(conn, ratios=(0.6, 0.2, 0.2))
    provider = llm.FakeProvider()
    style.extract(conn, provider, min_chars=100)
    cluster.run(conn, provider, k=2, min_chars=100)
    profile.build(conn, provider, min_chars=100)
    first = artifact.export(conn, OUT)
    newer = profile.build(conn, provider, min_chars=100)
    conn.execute("UPDATE style_profiles SET status = 'retired' WHERE status = 'active'")
    conn.execute("UPDATE style_profiles SET status = 'active' WHERE id = ?", (newer["id"],))
    second = artifact.export(conn, OUT)
    print(first["artifact_id"], second["artifact_id"])


if __name__ == "__main__":
    main()
