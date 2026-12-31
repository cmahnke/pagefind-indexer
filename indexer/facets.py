#!/usr/bin/env python3
"""Facet extraction helpers: value normalization and German date parsing.

Generic subset of the kundenbuch facet extraction: entity *markup*
(persName/placeName/orgName/date[@when] elements mapped onto canonical
lines) plus regex dates over line text. Corpus-specific matching against
archived alternative transcriptions stays in kundenbuch. Data tables
(months, patterns, pivot, normalization params) live in the mapping's
``extraction:`` section with identical built-in defaults here.
"""
import re
import xml.etree.ElementTree as ET
from pathlib import Path

FACET_KEYS = ("person", "place", "org", "date", "year")

DEFAULT_EXTRACTION = {
    "facetKeys": ["person", "place", "org", "date", "year"],
    "deriveYearFrom": "date",
    "months": {"januar": 1, "februar": 2, "märz": 3, "april": 4, "mai": 5, "juni": 6,
               "juli": 7, "august": 8, "september": 9, "oktober": 10, "november": 11, "dezember": 12},
    "datePatterns": [
        r"(?P<day>\d{1,2})\.\s*(?P<month>Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\w*\s*(?P<year>\d{2,4})",
        r"(?P<day>\d{1,2})\.(?P<month>\d{1,2})\.(?P<year>\d{2,4})",
    ],
    "twoDigitYearPivot": 30,
    "normalize": {"stripTrailing": ".,;:", "stripParentheticalSuffix": True},
    "surnameFallback": {"keys": ["person"], "minLength": 4},
    "archiveExclude": ["gesamt"],
}


def extraction_config(mapping: dict | None = None) -> dict:
    cfg = dict(DEFAULT_EXTRACTION)
    if mapping:
        cfg.update(mapping.get("extraction") or {})
    return cfg


def normalize_value(text: str, cfg: dict | None = None) -> str:
    norm = (cfg or DEFAULT_EXTRACTION["normalize"])
    text = re.sub(r"\s+", " ", text).strip()
    if norm.get("stripParentheticalSuffix"):
        text = re.sub(r"\s*\([^)]*\)\s*$", "", text).strip()
    return text.rstrip(norm.get("stripTrailing", ".,;:"))


def normalize_for_match(text: str, cfg: dict | None = None) -> str:
    return normalize_value(text, cfg).lower()


def _iso(year: int, month: int, day: int, pivot: int = 30) -> str | None:
    if year < 100:
        year += 1900 if year >= pivot else 2000
    if not (1 <= month <= 12 and 1 <= day <= 31):
        return None
    return f"{year:04d}-{month:02d}-{day:02d}"


def regex_dates(line_text: str, cfg: dict | None = None) -> list[str]:
    cfg = cfg or DEFAULT_EXTRACTION
    months = cfg.get("months", DEFAULT_EXTRACTION["months"])
    pivot = cfg.get("twoDigitYearPivot", 30)
    out = []
    for pattern in cfg["datePatterns"]:
        for m in re.finditer(pattern, line_text, re.IGNORECASE):
            month_raw = m.group("month")
            if month_raw.isalpha():
                month = months.get(month_raw.lower())
                if month is None:
                    continue
            else:
                month = int(month_raw)
            iso = _iso(int(m.group("year")), month, int(m.group("day")), pivot)
            if iso and iso not in out:
                out.append(iso)
    return out


def _local(tag: str) -> str:
    return tag.split("}")[-1] if isinstance(tag, str) else ""


def _entity_elements(root, entities_spec: dict):
    """Yield (key, raw_text, when, facs_word_ids) for entity elements.

    Works on ElementTree and lxml trees (``.iter()`` API) as well as
    BeautifulSoup (``find_all``). entities_spec maps element local-name
    -> facet key, or {key, whenAttr} for date-like elements.
    """
    if hasattr(root, "find_all"):
        elements = root.find_all(True)
    else:
        elements = root.iter()
    for el in elements:
        spec = entities_spec.get(_local(el.tag if not hasattr(el, "name") or el.name else el.name))
        if not spec:
            continue
        if isinstance(spec, dict):
            key = spec.get("key")
            when = el.get(spec.get("whenAttr")) if spec.get("whenAttr") else None
        else:
            key, when = spec, None
        facs = []
        descendants = el.find_all(True) if hasattr(el, "find_all") else el.iter()
        for desc in descendants:
            f = desc.get("facs")
            if f:
                facs.append(f.lstrip("#"))
        text = el.get_text() if hasattr(el, "get_text") else "".join(el.itertext())
        yield key, text, when, facs


def _date_facet_values(raw_text: str, when: str | None, cfg: dict) -> list[str]:
    values = []
    if when and re.match(r"^\d{4}(-\d{2}){0,2}$", when.strip()):
        values.append(when.strip())
    for iso in regex_dates(raw_text, cfg):
        if iso not in values:
            values.append(iso)
    return values


def build_facet_map(parsed_by_stem: dict[str, dict], cfg: dict):
    """Facet skeletons + lookup indexes for extract_facets()."""
    facet_keys = tuple(cfg.get("facetKeys", FACET_KEYS))
    facets: dict[str, list[dict[str, set]]] = {
        stem: [{key: set() for key in facet_keys} for _ in parsed["lines"]]
        for stem, parsed in parsed_by_stem.items()
    }
    word_line: dict[str, tuple[str, int]] = {}
    line_dates: dict[str, list[list[str]]] = {}
    norm_cfg = cfg.get("normalize")
    for stem, parsed in parsed_by_stem.items():
        line_dates[stem] = []
        for idx, line in enumerate(parsed["lines"]):
            for w in line["words"]:
                if w["id"]:
                    word_line[w["id"]] = (stem, idx)
            line_dates[stem].append(regex_dates(line["text"], cfg))
    return facets, word_line, line_dates, norm_cfg


def extract_facets(parsed_by_stem, doc_roots, mapping: dict | None = None):
    """Markup + regex-date facet extraction over canonical records.

    doc_roots maps stem -> parsed XML/HTML tree (from segmenter records'
    internal "_root"); stems without a root (or without entity markup)
    simply contribute no markup hits. Returns (facets, stats) like the
    kundenbuch pipeline: facets[stem] parallel to parsed lines of
    {key: set(values)}.
    """
    from indexer.segmenter import load_index_mapping

    mapping = mapping or load_index_mapping()
    cfg = extraction_config(mapping)
    entities_spec = mapping.get("entities", {}) if isinstance(mapping, dict) else {}
    facets, word_line, line_dates, norm_cfg = build_facet_map(parsed_by_stem, cfg)
    stats = {"markup": 0, "text_match": 0, "date_match": 0, "regex_date": 0, "unmatched": 0}
    derive_from = cfg.get("deriveYearFrom", "date")

    def add(stem, line_idx, key, value):
        facets[stem][line_idx][key].add(value)
        if key == derive_from:
            facets[stem][line_idx].setdefault("year", set()).add(value[:4])

    def apply_entity(stem_hint, relations):
        for key, raw_text, when, facs in relations:
            targets = [word_line[f] for f in facs if f in word_line and word_line[f][0] == stem_hint]
            if targets:
                for s, idx in targets:
                    if key == "date":
                        for v in _date_facet_values(raw_text, when, cfg):
                            add(s, idx, "date", v)
                    else:
                        add(s, idx, key, normalize_value(raw_text, norm_cfg))
                stats["markup"] += 1
                continue
            stats["unmatched"] += 1

    for stem, root in (doc_roots or {}).items():
        if root is not None:
            apply_entity(stem, list(_entity_elements(root, entities_spec)))

    # Regex-date supplement on lines without any date facet yet
    for stem, parsed in parsed_by_stem.items():
        for idx, line in enumerate(parsed["lines"]):
            if facets[stem][idx].get("date"):
                continue
            for iso in line_dates[stem][idx]:
                add(stem, idx, "date", iso)
                stats["regex_date"] += 1
    return facets, stats


# ---------------------------------------------------------------- enrichment
# Callable index enrichment functions (registered in pagefind_indexer.py
# globals as `normalize` / `german_date`).

def normalize(node, attribute=None):
    if attribute is None:
        text = node.text
    elif node.has_attr(attribute):
        text = node[attribute]
    else:
        return ""
    if isinstance(text, list):
        text = " ".join(text)
    return normalize_value(text)


def german_date(node, attribute=None, mode="iso"):
    if attribute is None:
        text = node.get_text() if hasattr(node, "get_text") else node.text
    elif node.has_attr(attribute):
        text = node[attribute]
        if isinstance(text, list):
            text = " ".join(text)
    else:
        return ""
    dates = regex_dates(text)
    if not dates:
        return ""
    return dates[0][:4] if mode == "year" else dates[0]
