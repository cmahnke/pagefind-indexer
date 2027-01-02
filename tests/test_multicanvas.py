"""Multi-canvas segmentation tests (mirror ts/test/multicanvas.test.mjs).

Covers parse_documents() on a multi-surface TEI document (per-canvas
stems/dims/lines, facet markup pairing), fail-fast semantics for
undeterminable/duplicate canvas stems, and the 1-based `page` meta
assigned by segment_sources() from canvas enumeration order.
"""
import pathlib
import sys
import tempfile

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer.segmenter import parse_documents, segment_sources  # noqa: E402
from indexer.facets import extract_facets  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
MULTI = FIXTURES / "sources-site" / "multi.tei.xml"


def test_parse_multi_canvas_te():
    docs = parse_documents(MULTI)
    assert [d["stem"] for d in docs] == ["alpha", "beta", "empty"]
    assert [(d["img_w"], d["img_h"]) for d in docs] == [(1000, 1400), (1200, 1500), (800, 900)]
    assert [[l["line_id"] for l in d["lines"]] for d in docs] == [
        ["a-l001", "a-l002"], ["b-l001"], [],
    ]
    assert docs[0]["lines"][0]["text"] == "Alpha"
    assert docs[1]["lines"][0]["text"] == "Beta"


def test_multi_canvas_facet_markup_pairing():
    docs = parse_documents(MULTI)
    parsed = {d["stem"]: d for d in docs}
    roots = {d["stem"]: d["_root"] for d in docs}
    facets, stats = extract_facets(parsed, roots)
    assert facets["alpha"][1]["place"] == {"Darlingerode"}
    assert stats["markup"] >= 1


def test_segment_sources_page_enumeration(tmp_path):
    pages = segment_sources([{
        "dir": str(FIXTURES / "sources-site"), "mapping": None,
        "records": False, "exclude": [],
    }])
    by_rel = {rel: html for rel, _fp, html in pages}
    # Per-document page numbers: page001/doc pages restart per file.
    # multi.tei.xml canvases alpha/beta/empty are pages 1/2/3 in doc
    # "multi.tei"; sample.alto.xml (doc "sample.alto") and sample.hocr
    # (doc "sample") share canvas stem "sample" in one directory ->
    # collision-namespaced staging paths, each page 1 in its own doc.
    assert 'data-pagefind-meta="page:1"' in by_rel["page001_l001.html"]
    assert 'data-pagefind-meta="doc:001_page001"' in by_rel["page001_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["alpha_l001.html"]
    assert 'data-pagefind-meta="doc:multi.tei"' in by_rel["alpha_l001.html"]
    assert 'data-pagefind-meta="page:2"' in by_rel["beta_l001.html"]
    assert 'data-pagefind-meta="doc:multi.tei"' in by_rel["beta_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["page-words_l001.html"]
    assert 'data-pagefind-meta="doc:page-words"' in by_rel["page-words_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["sample.alto/sample_l001.html"]
    assert 'data-pagefind-meta="doc:sample.alto"' in by_rel["sample.alto/sample_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["sample/sample_l001.html"]
    assert 'data-pagefind-meta="doc:sample"' in by_rel["sample/sample_l001.html"]
    # Every generated page carries doc meta + doc filter + page meta.
    for html in by_rel.values():
        assert 'data-pagefind-meta="doc:' in html
        assert 'data-pagefind-filter="doc"' in html
        assert 'data-pagefind-meta="page:' in html


def test_two_documents_per_doc_pages():
    pages = segment_sources([{
        "dir": str(FIXTURES / "two-docs"), "mapping": None,
        "records": False, "exclude": [],
    }])
    by_rel = {rel: html for rel, _fp, html in pages}
    assert 'data-pagefind-meta="doc:a"' in by_rel["a1_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["a1_l001.html"]
    assert 'data-pagefind-meta="page:2"' in by_rel["a2_l001.html"]
    assert 'data-pagefind-meta="doc:b"' in by_rel["b1_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["b1_l001.html"]
    assert 'data-pagefind-meta="page:2"' in by_rel["b2_l001.html"]


def test_colliding_stems_namespaced(tmp_path):
    out = tmp_path / "out"
    pages = segment_sources([{
        "dir": str(FIXTURES / "collide-docs"), "mapping": None,
        "records": True, "exclude": [],
    }], output_dir=str(out))
    rels = [rel for rel, _fp, _html in pages]
    assert "x/page001_l001.html" in rels
    assert "y/page001_l001.html" in rels
    assert (out / "records" / "x" / "page001.json").is_file()
    assert (out / "records" / "y" / "page001.json").is_file()
    by_rel = {rel: html for rel, _fp, html in pages}
    assert 'data-pagefind-meta="doc:x"' in by_rel["x/page001_l001.html"]
    assert 'data-pagefind-meta="doc:y"' in by_rel["y/page001_l001.html"]


def test_undeterminable_canvas_stem_fails(tmp_path):
    doc = tmp_path / "multi.xml"
    doc.write_text(
        '<?xml version="1.0"?><TEI xmlns="http://www.tei-c.org/ns/1.0">'
        "<facsimile>"
        '<surface lrx="100" lry="100"><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l1"/></surface>'
        '<surface lrx="100" lry="100"><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l2"/></surface>'
        "</facsimile><text><body><p>x</p></body></text></TEI>",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="no determinable stem"):
        parse_documents(doc)


def test_duplicate_canvas_stem_fails(tmp_path):
    doc = tmp_path / "multi.xml"
    doc.write_text(
        '<?xml version="1.0"?><TEI xmlns="http://www.tei-c.org/ns/1.0">'
        "<facsimile>"
        '<surface lrx="100" lry="100"><graphic url="images/dup.jpg"/><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l1"/></surface>'
        '<surface lrx="100" lry="100"><graphic url="images/dup.jpg"/><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l2"/></surface>'
        "</facsimile><text><body><p>x</p></body></text></TEI>",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicate canvas stem"):
        parse_documents(doc)
