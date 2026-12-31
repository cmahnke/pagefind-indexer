"""Extraction-time alias folding tests (additions only).

Pins: with facets.entities table present, segmented facet spans and
preprocessor filter values are canonicalized BEFORE indexing; without
a table, values pass through unchanged. Mirror: ts/test/aliasfold.test.mjs.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer.pagefind_indexer import _load_entities_table, preprocess_html_file  # noqa: E402
from indexer.segmenter import segment_sources  # noqa: E402

TEI_ENTITY = """<?xml version="1.0"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <facsimile><surface lrx="1000" lry="1000">
    <zone type="line" xml:id="l1" points="0,0 500,0 500,50 0,50">
      <zone type="word" xml:id="w1" points="0,0 100,0 100,20 0,20"/>
      <zone type="word" xml:id="w2" points="110,0 300,0 300,20 110,20"/>
    </zone>
  </surface></facsimile>
  <text><body><p><placeName><w facs="#w1">Wgd</w></placeName> <w facs="#w2">town</w></p></body></text>
</TEI>
"""


def _write_entities(tmp_path):
    p = tmp_path / "entities.yaml"
    p.write_text(
        'place:\n  Wernigerode:\n    aliases: [Wernigerode, Wgd]\n'
        '    authority: GND\n    id: "4065649-4"\n    uri: "https://d-nb.info/gnd/4065649-4"\n',
        encoding="utf-8",
    )
    return p


def test_load_entities_table(tmp_path):
    _auth, amap = _load_entities_table(str(_write_entities(tmp_path)))
    assert amap == {"place": {"Wernigerode": "Wernigerode", "Wgd": "Wernigerode"}}


def test_segmented_spans_folded_with_table(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "001_alias.xml").write_text(TEI_ENTITY, encoding="utf-8")
    _auth, amap = _load_entities_table(str(_write_entities(tmp_path)))
    pages = segment_sources(
        [{"dir": str(src), "mapping": None, "pageOrderFrom": None, "records": False, "exclude": []}],
        entities_alias_maps=amap,
    )
    html = pages[0][2]
    assert 'data-pagefind-filter="place" hidden>Wernigerode<' in html
    assert ">Wgd<" not in html.split("data-pagefind-filter")[1] if "data-pagefind-filter" in html else True


def test_segmented_spans_raw_without_table(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "001_alias.xml").write_text(TEI_ENTITY, encoding="utf-8")
    pages = segment_sources(
        [{"dir": str(src), "mapping": None, "pageOrderFrom": None, "records": False, "exclude": []}],
    )
    assert 'data-pagefind-filter="place" hidden>Wgd<' in pages[0][2]


def test_preprocess_filter_values_folded(tmp_path):
    html = tmp_path / "p.html"
    html.write_text(
        '<html lang="de"><body><div class="content-container"><p>Wgd.</p></div></body></html>',
        encoding="utf-8",
    )
    config = {
        "body": [".content-container"],
        "filter": {"place": [{"p": {"function": "normalize"}}]},
    }
    _auth, amap = _load_entities_table(str(_write_entities(tmp_path)))
    folded = preprocess_html_file(str(html), config, entities_alias_maps=amap)
    assert 'data-pagefind-filter-place="Wernigerode"' in folded
    raw = preprocess_html_file(str(html), config)
    assert 'data-pagefind-filter-place="Wgd"' in raw
