from conftest import FIXTURE

from pwe import hatena


def test_parse_fixture():
    entries = hatena.parse(FIXTURE.read_text(encoding="utf-8"))
    assert len(entries) == 35
    first = entries[0]
    assert first.title == "近所のパン屋の話"
    assert first.basename == "2016/01/01/210000"
    assert first.date == "2016-01-01T21:00:00"
    assert first.categories == ["日記"]
    assert first.body.startswith("<p>")
    assert [e.status for e in entries].count("draft") == 1
    assert sum(1 for e in entries if e.basename is None) == 1


def test_parse_minimal_entry_and_crlf():
    text = (
        "TITLE: a\r\nDATE: 02/03/2020 01:02:03\r\n-----\r\n"
        "BODY:\r\n<p>x</p>\r\n-----\r\n--------\r\n"
    )
    [e] = hatena.parse(text)
    assert e.title == "a" and e.body == "<p>x</p>" and e.status == "publish"


def test_entry_url():
    assert (
        hatena.entry_url("https://b.example/", "2020/01/01/1")
        == "https://b.example/entry/2020/01/01/1"
    )
    assert hatena.entry_url(None, "x") is None
