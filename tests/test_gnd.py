"""Unit tests for the GND enrichment functions (indexer/gnd.py).

Mirrors ts/test/gnd.test.mjs: same fixture record, same expectations.
HTTP is stubbed at the session level; no network is touched.
"""
import copy
import json
import pathlib
import sys
from types import SimpleNamespace

import pytest
import requests
from bs4 import BeautifulSoup

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer import gnd  # noqa: E402
from indexer.pagefind_indexer import preprocess_html_file  # noqa: E402
from test_pagefind_indexer import attrs_of  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"

RECORDS = {
    "1149180323": {
        "gndIdentifier": "1149180323",
        "preferredName": "Darlingerode",
        "variantName": ["Darlingerode (Harz)", "Darlingerode, Ilsenburg"],
        "type": ["PlaceOrGeographicName", "AuthorityResource"],
    },
    "4065649-4": {
        "gndIdentifier": "4065649-4",
        "preferredName": "Wernigerode",
        "variantName": [{"label": "Wernigerode (Harz)"}],
        "type": ["CorporateBody", "PlaceOrGeographicName"],
    },
    "12345-6": {
        "gndIdentifier": "12345-6",
        "preferredName": "Hans Schmidt",
        "type": ["DifferentiatedPerson"],
    },
}


class FakeResponse:
    def __init__(self, payload=None, error=None):
        self._payload = payload
        self._error = error

    def raise_for_status(self):
        if self._error:
            raise self._error

    def json(self):
        return copy.deepcopy(self._payload)


class FakeSession:
    def __init__(self):
        self.calls = []

    def get(self, url, headers=None, **kw):
        self.calls.append(url)
        gid = url.rstrip("/").rsplit("/", 1)[-1].removesuffix(".json")
        if gid not in RECORDS:
            return FakeResponse(error=requests.exceptions.HTTPError("404"))
        return FakeResponse(payload=RECORDS[gid])


@pytest.fixture(autouse=True)
def fake_session(monkeypatch):
    gnd.gnd_cache.clear()
    fake = FakeSession()
    monkeypatch.setattr(gnd, "session", fake)
    yield fake
    gnd.gnd_cache.clear()
    gnd.session = gnd.LimiterSession(per_second=1)


def node_with(attrs, text=""):
    soup = BeautifulSoup(f'<a {" ".join(f"{k}={chr(34)}{v}{chr(34)}" for k, v in attrs.items())}>{text}</a>', "html.parser")
    return soup.find("a")


def test_normalize_gnd_id():
    assert gnd.normalize_gnd_id("1149180323") == "1149180323"
    assert gnd.normalize_gnd_id("GND 1149180323") == "1149180323"
    assert gnd.normalize_gnd_id("gnd:1149180323") == "1149180323"
    assert gnd.normalize_gnd_id("https://d-nb.info/gnd/1149180323") == "1149180323"
    assert gnd.normalize_gnd_id("https://lobid.org/gnd/1149180323.json") == "1149180323"
    assert gnd.normalize_gnd_id("nope") is None
    assert gnd.normalize_gnd_id("") is None
    assert gnd.normalize_gnd_id(None) is None


def test_get_labels_and_cache(fake_session):
    assert gnd.get_labels("1149180323") == "Darlingerode (Harz);Darlingerode, Ilsenburg"
    assert gnd.get_labels("1149180323") == "Darlingerode (Harz);Darlingerode, Ilsenburg"
    assert len(fake_session.calls) == 1


def test_get_labels_object_variants(fake_session):
    assert gnd.get_labels("4065649-4") == "Wernigerode (Harz)"


def test_get_labels_http_error(fake_session):
    assert gnd.get_labels("9999999-9") == ""


def test_get_base_type_place_person_org(fake_session):
    assert gnd.get_base_type("1149180323")["label"] == "Place"
    assert gnd.get_base_type("12345-6")["label"] == "Person"
    assert gnd.get_base_type("4065649-4")["label"] == "Place"  # Place beats CorporateBody


def test_get_base_type_unknown_and_default(fake_session):
    assert gnd.get_base_type("9999999-9") is None
    assert gnd.get_base_type("9999999-9", default_label="Thing") is None  # no record, no default
    RECORDS["7777777-7"] = {"gndIdentifier": "7777777-7", "type": ["SomethingElse"]}
    assert gnd.get_base_type("7777777-7") is None
    assert gnd.get_base_type("7777777-7", default_label="Thing")["label"] == "Thing"


def test_gnd_type_and_variants_functions(fake_session):
    el = node_with({"data-gnd-entity": "https://d-nb.info/gnd/1149180323"}, "Darlingerode")
    assert gnd.type(el) == "Place"
    assert gnd.variants(el) == "Darlingerode (Harz);Darlingerode, Ilsenburg"
    bad = node_with({"data-gnd-entity": "not-an-id"}, "x")
    assert gnd.type(bad) == ""
    assert gnd.variants(bad) == ""


def test_preprocess_gnd_config_matches_oracle(fake_session):
    from indexer.pagefind_indexer import load_config

    config = load_config(str(FIXTURES / "config-gnd.yaml"))
    fp = str(FIXTURES / "gnd-site" / "index.html")
    processed = preprocess_html_file(fp, config["index"])
    expected = json.loads((FIXTURES / "expected" / "gnd.json").read_text(encoding="utf-8"))
    assert attrs_of(processed) == expected["elements"]


def test_run_wires_gnd_rate_limit(tmp_path, monkeypatch):
    # run() must apply --limit to the GND limiter as well as Wikidata's.
    # The config lacks `content:`, so resolve fails after the wiring.
    from indexer.pagefind_indexer import run

    cfg = tmp_path / "c.yaml"
    cfg.write_text("files:\n  source: s\nindex:\n  body: [x]\n", encoding="utf-8")
    calls = []
    monkeypatch.setattr(gnd, "set_rate_limit", lambda per_second: calls.append(per_second))
    args = SimpleNamespace(
        config=str(cfg), index=None, source=None, output=None, limit=7, debug=False
    )
    with pytest.raises(Exception):
        run(args)
    assert calls == [7]
