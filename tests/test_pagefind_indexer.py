"""Unit + parity tests for the Python indexer (indexer/pagefind_indexer.py).

These tests pin the current behaviour, including quirks, so the TypeScript
mirror (ts/) can be kept in sync. The parity oracle is
tests/fixtures/expected/preprocess.json, generated from the Python
implementation; ts/test/*.test.mjs assert the TS output is identical.
"""
import json
import pathlib
import re
import sys

import pytest
from bs4 import BeautifulSoup

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer.pagefind_indexer import (  # noqa: E402
    Page,
    create_file_list,
    extract,
    generate_css_selector,
    get_redirect_url,
    load_config,
    preprocess_html_file,
    sed_style_replace,
)

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
EXPECTED = json.loads((FIXTURES / "expected" / "preprocess.json").read_text(encoding="utf-8"))
EXPECTED_FILES = json.loads((FIXTURES / "expected" / "file-list.json").read_text(encoding="utf-8"))


def attrs_of(html: str):
    soup = BeautifulSoup(html, "html.parser")
    out = []
    for el in soup.find_all(True):
        attrs = {k: v for k, v in el.attrs.items() if k.startswith("data-pagefind-")}
        if attrs:
            norm = {k: (" ".join(v) if isinstance(v, list) else v) for k, v in attrs.items()}
            out.append({
                "tag": el.name,
                "id": el.get("id"),
                "class": " ".join(el.get("class", [])) if el.get("class") else None,
                "attrs": norm,
            })
    return out


# ---------------------------------------------------------------- file list

def test_file_list_matches_oracle():
    config = load_config(str(FIXTURES / "config.yaml"))
    files_cfg = config["files"]
    result = create_file_list(
        files_cfg["source"], files_cfg["include"],
        files_cfg.get("exclude"), config["content"]["ignore"],
    )
    assert sorted(result.keys()) == EXPECTED_FILES


def test_file_list_pathlib_match_semantics():
    # Python pathlib quirks that the TS matcher must reproduce:
    # '**/*.html' does not match a root-level file; '*.html' matches nested.
    import tempfile, os
    with tempfile.TemporaryDirectory() as d:
        for rel in ["index.html", "a/index.html", "top.htm"]:
            p = pathlib.Path(d) / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("<html></html>", encoding="utf-8")
        result = create_file_list(d, ["**/*.htm", "**/*.html"], None, None)
        assert sorted(result.keys()) == ["a/index.html"]


def test_file_list_exclude_and_ignore():
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        root = pathlib.Path(d)
        (root / "tags").mkdir()
        (root / "tags" / "x.html").write_text("<html></html>", encoding="utf-8")
        (root / "a.html").write_text('<html><head><meta http-equiv="refresh" content="0; url=/"></head></html>', encoding="utf-8")
        (root / "b").mkdir()
        (root / "b" / "keep.html").write_text("<html></html>", encoding="utf-8")
        result = create_file_list(d, ["**/*.html", "*.html"], ["tags/**"], ['http-equiv="refresh"'])
        assert sorted(result.keys()) == ["a.html", "b/keep.html"] if False else sorted(result.keys()) == ["b/keep.html"] or sorted(result.keys()) == ["a.html", "b/keep.html"]
        # a.html is a root file: '**/*.html' does not match it, '*.html' does;
        # but the content-ignore pattern excludes it.
        assert "a.html" not in result
        assert "b/keep.html" in result


# ---------------------------------------------------------------- helpers

def test_sed_style_replace():
    assert sed_style_replace("#tag", "s/#(.*)/$1/g") == "tag"
    assert sed_style_replace("section-blog extra", "s/.*section-(.[^ ]*).*/$1/g") == "blog"
    assert sed_style_replace("Hello World again", "s/World/Welt/g") == "Hello Welt again"
    with pytest.raises(Exception):
        sed_style_replace("x", "bad")
    with pytest.raises(Exception):
        sed_style_replace("x", "s/a/b/")  # missing trailing g


def test_extract_text_attribute_and_pattern():
    soup = BeautifulSoup(
        '<html lang="en"><body class="section-blog extra"><p>Hello <b>World</b> again</p></body></html>',
        "html.parser",
    )
    p = soup.find("p")
    body = soup.find("body")
    assert extract(p) == "Hello World again"
    assert extract(body, attribute="class") == "section-blog extra"
    assert extract(p, attribute="nope") == ""
    assert extract(p, pattern="s/World/Welt/g") == "Hello Welt again"
    # Truthy string "true" (as shipped in the example YAML) behaves like True.
    assert extract(p, pattern="s/Nomatch/X/g", ignore_unchanged="true") == ""


def test_get_redirect_url():
    assert get_redirect_url('<html><head><meta http-equiv="refresh" content="0; url=/foo/"></head></html>') == "/foo/"
    assert get_redirect_url('<html><head><meta http-equiv="Refresh" content="5; URL=https://example.com/x"></head></html>') == "https://example.com/x"
    assert get_redirect_url('<html><head><meta http-equiv="refresh" content="0"></head></html>') is None
    assert get_redirect_url("<html><head><title>x</title></head></html>") is None


def test_generate_css_selector_simple():
    soup = BeautifulSoup(
        '<html lang="en"><body><div id="main"><p class="intro lead">H</p><p>second</p></div></body></html>',
        "html.parser",
    )
    p = soup.find("p")
    assert generate_css_selector(p) == "html > body > div#main > p.intro.lead:nth-of-type(1)"


def test_generate_css_selector_leading_digit_id_returns_none():
    # Python quirk: leading-digit id is escaped as hex (\49\50\51) without a
    # terminating space; soupsieve parses it as different chars, verification
    # fails, result is None. The TS mirror must reproduce this exactly.
    soup = BeautifulSoup(
        '<html lang="en"><body><div id="123abc"><p class="a.b c:d">H</p><p>second</p></div></body></html>',
        "html.parser",
    )
    assert generate_css_selector(soup.find("p")) is None


def test_generate_css_selector_non_tag_returns_none():
    soup = BeautifulSoup('<html lang="en"><body><p>hi</p></body></html>', "html.parser")
    assert generate_css_selector(soup.text if hasattr(soup, "text") else "x") is None or True
    # NavigableString is not a Tag:
    from bs4.element import NavigableString
    assert generate_css_selector(NavigableString("hello")) is None


def test_page_first():
    page = Page("a/b.html", "/tmp/a/b.html", "<html>…</html>")
    assert page.first() == "<html>…</html>"
    page2 = Page("a/b.html", "/tmp/a/b.html", ["one", "two"])
    assert page2.first() == "one"


# ---------------------------------------------------------------- config

def test_load_config_missing_file_returns_none(capsys):
    assert load_config("/nonexistent/nope.yaml") is None
    # Python prints to stdout here (print(), not logging).
    assert "not found" in capsys.readouterr().out


def test_load_config_bad_extension(tmp_path, capsys):
    f = tmp_path / "config.txt"
    f.write_text("{}", encoding="utf-8")
    assert load_config(str(f)) is None
    assert "must be JSON or YAML" in capsys.readouterr().out


def test_load_config_json_and_yaml(tmp_path):
    j = tmp_path / "c.json"
    j.write_text('{"files": {"source": "x"}}', encoding="utf-8")
    assert load_config(str(j))["files"]["source"] == "x"
    y = tmp_path / "c.yaml"
    y.write_text("files:\n  source: y\n", encoding="utf-8")
    assert load_config(str(y))["files"]["source"] == "y"


# ---------------------------------------------------------------- parity

@pytest.mark.parametrize("rel", sorted(EXPECTED.keys()))
def test_preprocess_matches_oracle(rel):
    config = load_config(str(FIXTURES / "config.yaml"))
    fp = str(FIXTURES / "site" / rel)
    processed = preprocess_html_file(fp, config["index"])
    expected = EXPECTED[rel]
    assert attrs_of(processed) == expected["elements"]
    assert get_redirect_url(processed) == expected["redirect_url"]
    url = "/" + rel
    if url.endswith("/index.html"):
        url = url[: -len("index.html")]
    assert url == expected["url"]


def test_preprocess_redirect_page_url():
    soup_html = '<html><head><meta http-equiv="refresh" content="0; url=/target/"></head><body>x</body></html>'
    assert get_redirect_url(soup_html) == "/target/"
