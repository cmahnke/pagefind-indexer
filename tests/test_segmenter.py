"""Unit + parity tests for the generic segmenter and facet extraction.

New-feature tests only (added alongside the frozen existing suites).
The oracle is tests/fixtures/expected/sources.json, generated from the
Python implementation; ts/test/segmenter.test.mjs asserts the TS mirror
produces identical staging pages.
"""
import json
import pathlib
import sys
import tempfile

import pytest
from bs4 import BeautifulSoup

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer.pagefind_indexer import (  # noqa: E402
    ConfigError,
    Page,
    _collect_facet_counts,
    _write_facets_sidecar,
    load_config,
    preprocess_html_file,
    resolve_index,
)
from indexer.segmenter import detect_format, segment_sources  # noqa: E402
from indexer.facets import german_date, normalize  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
EXPECTED_SOURCES = json.loads((FIXTURES / "expected" / "sources.json").read_text(encoding="utf-8"))


def attrs_of(html: str):
    soup = BeautifulSoup(html, "html.parser")
    return [
        (el.name, dict(el.attrs))
        for el in soup.find_all(True)
        if any(k.startswith("data-pagefind-") for k in el.attrs)
    ]


# ------------------------------------------------------------------ resolve

def base_config(extra=None):
    cfg = {
        "files": {"source": "tests/fixtures/site", "output": "out"},
        "content": {"ignore": []},
        "index": {"body": [".content-container"]},
    }
    cfg.update(extra or {})
    return cfg


def test_resolve_sources_absent_defaults():
    r = resolve_index(base_config())
    assert r["sources"] == []
    assert r["facets_config"] is None


def test_resolve_sources_normalized():
    r = resolve_index(base_config({
        "sources": [{"dir": "a/b", "records": True, "exclude": ["x.xml"]}],
        "facets": {"sidecar": True, "entities": "config/entities.yaml"},
    }))
    assert r["sources"] == [{"dir": "a/b", "mapping": None, "records": True, "exclude": ["x.xml"]}]
    assert r["facets_config"] == {"sidecar": True, "entities": "config/entities.yaml"}


@pytest.mark.parametrize("sources,msg", [
    ("notalist", "'sources:' must be a list of mappings"),
    (["notmap"], "'sources:' entries must be mappings"),
    ([{"records": True}], "sources entry requires 'dir'"),
    ([{"dir": "x", "exclude": "y"}], "'sources.exclude' must be a list of strings"),
])
def test_resolve_sources_invalid(sources, msg):
    with pytest.raises(ConfigError) as e:
        resolve_index(base_config({"sources": sources}))
    assert msg in str(e.value)


# ------------------------------------------------------------------ functions

def _node(html):
    return BeautifulSoup(html, "html.parser").find(True)


def test_normalize_function():
    el = _node('<p data-x="  Schmidt , "> 2.   Januar  1969 </p>')
    assert normalize(el) == "2. Januar 1969"
    assert normalize(el, attribute="data-x") == "Schmidt "
    assert normalize(el, attribute="missing") == ""


def test_german_date_function():
    el = _node("<p>vom 2. Januar 1969 bis 15.10.84</p>")
    assert german_date(el) == "1969-01-02"
    assert german_date(el, mode="year") == "1969"
    assert german_date(_node("<p>no date</p>")) == ""


def test_preprocess_with_new_functions(tmp_path):
    html = tmp_path / "p.html"
    html.write_text(
        '<html lang="de"><body><div class="content-container">'
        '<p data-when=" 15.10.84 "> 2.   Januar  1969 </p>'
        "</div></body></html>",
        encoding="utf-8",
    )
    processed = preprocess_html_file(str(html), {
        "body": [".content-container"],
        "filter": {
            "date": [{"p": {"function": "german_date", "args": {"attribute": "data-when"}}}],
            "year": [{"p": {"function": "german_date", "args": {"mode": "year"}}}],
            "clean": [{"p": {"function": "normalize"}}],
        },
    })
    by_attr = {}
    for _tag, attrs in attrs_of(processed):
        by_attr.update(attrs)
    assert by_attr.get("data-pagefind-filter-date") == "1984-10-15"
    assert by_attr.get("data-pagefind-filter-year") == "1969"
    assert by_attr.get("data-pagefind-filter-clean") == "2. Januar 1969"


# ------------------------------------------------------------------ segmenter

def test_detect_format_fixtures():
    assert detect_format(FIXTURES / "sources-site" / "001_page001.xml") == "tei"
    assert detect_format(FIXTURES / "sources-site" / "page-words.xml") == "page"
    assert detect_format(FIXTURES / "sources-site" / "sample.hocr") == "hocr"
    assert detect_format(FIXTURES / "sources-site" / "sample.alto.xml") == "alto"


def test_segment_sources_matches_oracle():
    with tempfile.TemporaryDirectory() as td:
        pages = segment_sources(
            [{"dir": str(FIXTURES / "sources-site"), "mapping": None, "records": True, "exclude": []}],
            output_dir=td,
        )
        got = [{"relativePath": rel, "content": html} for rel, _fp, html in pages]
        assert got == EXPECTED_SOURCES["pages"]
        records = {
            str(p.relative_to(td)): json.loads(p.read_text(encoding="utf-8"))
            for p in sorted(pathlib.Path(td).rglob("*.json"))
        }
        assert records == EXPECTED_SOURCES["records"]


def test_segment_sources_records_opt_in(tmp_path):
    pages = segment_sources([{"dir": str(FIXTURES / "sources-site"), "mapping": None, "records": False, "exclude": []}])
    assert pages
    assert not (tmp_path / "records").exists() or not list((tmp_path / "records").glob("*.json"))


# ------------------------------------------------------------------ sidecar

def test_collect_facet_counts_both_forms():
    pages = [
        Page("a.html", "/x/a.html", '<span data-pagefind-filter="place" hidden>D</span>'),
        Page("b.html", "/x/b.html", '<span data-pagefind-filter="place" hidden>D</span><p data-pagefind-filter-type="Place">t</p>'),
    ]
    counts = _collect_facet_counts(pages)
    assert dict(counts["place"]) == {"D": 2}
    assert dict(counts["type"]) == {"Place": 1}


def test_write_facets_sidecar_with_entities(tmp_path):
    entities = tmp_path / "entities.yaml"
    entities.write_text(
        "place:\n  Darlingerode:\n    aliases: [Darlingerode, D]\n"
        "    authority: GND\n    id: \"1149180323\"\n    uri: \"https://d-nb.info/gnd/1149180323\"\n",
        encoding="utf-8",
    )
    pages = [
        Page("a.html", "/x/a.html", '<span data-pagefind-filter="place" hidden>D</span>'),
        Page("b.html", "/x/b.html", '<span data-pagefind-filter="place" hidden>Darlingerode</span>'),
    ]
    out = tmp_path / "out"
    _write_facets_sidecar(pages, str(out), {"sidecar": True, "entities": str(entities)})
    data = json.loads((out / "facets.json").read_text(encoding="utf-8"))
    assert data == {"place": [{
        "value": "Darlingerode", "count": 2,
        "authority": "GND", "id": "1149180323", "uri": "https://d-nb.info/gnd/1149180323",
    }]}


def test_config_sources_fixture_loads():
    cfg = load_config(str(FIXTURES / "config-sources.yaml"))
    r = resolve_index(cfg)
    assert r["sources"] == [{
        "dir": "tests/fixtures/sources-site", "mapping": None, "records": True, "exclude": [],
    }]
    assert r["facets_config"] == {"sidecar": True, "entities": None}


# ------------------------------------------------------------------ sources-only

def test_resolve_sources_only_requires_output():
    cfg = {"sources": [{"dir": "a/b", "records": True}]}
    with pytest.raises(ConfigError, match="sources-only index requires an explicit output"):
        resolve_index(cfg)


def test_resolve_sources_only_with_cli_output():
    cfg = {"sources": [{"dir": "a/b", "records": True}]}
    r = resolve_index(cfg, cli_output="out")
    assert r["source_dir"] == "a/b"
    assert r["output_dir"] == "out"
    assert r["include"] is None and r["exclude"] is None and r["ignore"] is None
    assert r["index_config"] == {}
    assert r["html_source"] is False
    assert r["sources"] == [{"dir": "a/b", "mapping": None, "records": True, "exclude": []}]


def test_resolve_sources_only_apply_cli_false_rejected():
    cfg = {"sources": [{"dir": "a/b"}]}
    with pytest.raises(ConfigError, match="sources-only index requires an explicit output"):
        resolve_index(cfg, cli_output="out", apply_cli=False)


@pytest.mark.parametrize("cfg,msg", [
    ({}, "a sources-only index requires a non-empty 'sources:' section"),
    ({"sources": []}, "a sources-only index requires a non-empty 'sources:' section"),
    # Partial HTML sections keep historical errors (all-or-nothing).
    ({"sources": [{"dir": "a/b"}], "files": {"output": "o"}}, "No source directory configured"),
    ({"sources": [{"dir": "a/b"}], "content": {"ignore": []}}, "No file section in config!"),
    ({"sources": [{"dir": "a/b"}], "index": {"body": ["x"]}}, "No file section in config!"),
])
def test_resolve_sources_only_failures(cfg, msg):
    with pytest.raises(ConfigError, match=msg.replace("(", r"\(").replace(")", r"\)")):
        resolve_index(cfg, cli_output="out")


def test_resolve_full_config_html_source_true():
    r = resolve_index(base_config())
    assert r["html_source"] is True


def test_config_sources_only_fixture_resolves():
    cfg = load_config(str(FIXTURES / "config-sources-only.yaml"))
    r = resolve_index(cfg, cli_output="tests/fixtures/out-sources-only")
    assert r["source_dir"] == "tests/fixtures/sources-site"
    assert r["html_source"] is False
    assert r["facets_config"] == {"sidecar": True, "entities": None}
