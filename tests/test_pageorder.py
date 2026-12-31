"""Page-order derivation tests (additions only; mirror ts/test/pageorder.test.mjs).

Covers derive_page_order() for TEI combined docs, IIIF manifests, and
hOCR order docs, fail-fast semantics, and the `page` meta on segmented
pages (present only when pageOrderFrom is configured).
"""
import json
import pathlib
import sys
import tempfile

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer.segmenter import derive_page_order, segment_sources  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
ORDER = FIXTURES / "pageorder"


def test_derive_from_tei_combined():
    assert derive_page_order(ORDER / "order-tei.xml") == {"page001": 1, "page002": 2}


def test_derive_from_manifest_json():
    assert derive_page_order(ORDER / "order-manifest.json") == {"page001": 1, "page002": 2}


def test_derive_from_hocr():
    assert derive_page_order(ORDER / "order.hocr") == {"page001": 1, "page002": 2}


def test_derive_unsupported_suffix(tmp_path):
    f = tmp_path / "order.txt"
    f.write_text("page001\n", encoding="utf-8")
    with pytest.raises(ValueError, match="unsupported page order document"):
        derive_page_order(f)


def test_derive_duplicate_stem_fails(tmp_path):
    f = tmp_path / "order.json"
    f.write_text(json.dumps({"items": [{"id": "/canvas/page001"}, {"id": "/canvas/page001"}]}), encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate stem"):
        derive_page_order(f)


def test_segment_sources_emits_page_meta(tmp_path):
    order = tmp_path / "order.json"
    order.write_text(json.dumps({"items": [
        {"id": "/canvas/sample"}, {"id": "/canvas/page001"}, {"id": "/canvas/page-words"},
    ]}), encoding="utf-8")
    pages = segment_sources([{
        "dir": str(FIXTURES / "sources-site"), "mapping": None,
        "pageOrderFrom": str(order), "records": False, "exclude": [],
    }])
    by_rel = {rel: html for rel, _fp, html in pages}
    assert 'data-pagefind-meta="page:2"' in by_rel["page001_l001.html"]
    assert 'data-pagefind-meta="page:1"' in by_rel["sample_l001.html"]
    assert 'data-pagefind-meta="page:2"' in by_rel["page001_p001.html"]


def test_segment_sources_fails_on_unlisted_stem(tmp_path):
    with pytest.raises(ValueError, match="not in page order document"):
        segment_sources([{
            "dir": str(FIXTURES / "sources-site"), "mapping": None,
            "pageOrderFrom": str(ORDER / "order-manifest.json"), "records": False, "exclude": [],
        }])


def test_no_page_meta_without_order_doc():
    pages = segment_sources([{
        "dir": str(FIXTURES / "sources-site"), "mapping": None,
        "pageOrderFrom": None, "records": False, "exclude": [],
    }])
    assert all('data-pagefind-meta="page:' not in html for _r, _f, html in pages)
