import json
import logging
import re

import requests
from requests_ratelimiter import LimiterSession

log = logging.getLogger(__name__)

GND_ENDPOINT = "https://lobid.org/gnd"
GND_HEADERS = {
    "Accept": "application/json",
    "User-Agent": "PagefindExperimentalEnrich/0.0.1 (https://christianmahnke.de/) requests-python",
}

gnd_cache = {}
# Initialize with a default rate limit, can be overridden from the main script
session = LimiterSession(per_second=1)

# Ordered GND type -> base label mapping (first match wins). Mirrored in
# ts/src/gnd.ts; keep both tables identical.
BASE_TYPE_TABLE = [
    ({"Person", "DifferentiatedPerson", "UndifferentiatedPerson"}, "Person"),
    ({"PlaceOrGeographicName", "GeographicName"}, "Place"),
    ({"CorporateBody", "Company", "Institution", "OrganOfCorporateBody"}, "Organization"),
    ({"CreativeWork", "Work", "TextWork", "Map", "Image"}, "Work"),
    ({"Event", "HistoricalEvent"}, "Event"),
    ({"BuildingOrMemorial", "Building"}, "Building"),
]


def set_rate_limit(per_second):
    """Re-initialize the LimiterSession with a custom rate limit."""
    global session
    session = LimiterSession(per_second=per_second)


def normalize_gnd_id(value):
    """Accept bare ids, 'GND <id>'/'gnd:<id>', and d-nb.info/lobid URLs."""
    if value is None:
        return None
    s = str(value).strip()
    s = re.sub(r"(?i)^gnd[\s:]*", "", s)
    if "/" in s:
        s = s.rstrip("/").rsplit("/", 1)[-1]
    if s.lower().endswith(".json"):
        s = s[: -len(".json")]
    if re.fullmatch(r"[0-9][0-9Xx-]*", s):
        return s
    return None


def _get_record(gnd_id):
    """Fetch (and cache) one lobid GND record; None on any error."""
    if gnd_id in gnd_cache:
        return gnd_cache[gnd_id]
    try:
        log.debug(f"Querying GND for {gnd_id}")
        response = session.get(f"{GND_ENDPOINT}/{gnd_id}.json", headers=GND_HEADERS)
        response.raise_for_status()
        data = response.json()
    except requests.exceptions.RequestException as e:
        print(f"Error querying GND: {e}")
        return None
    except json.JSONDecodeError:
        print("Error decoding JSON response from GND.")
        return None
    except Exception as e:
        print(f"An unexpected error occurred: {e}")
        return None
    gnd_cache[gnd_id] = data
    return data


def get_labels(gnd_id, lang="de"):
    """Variant names of a GND record joined with ';' ('' on any failure).

    GND preferred names are overwhelmingly German; `lang` is accepted for
    symmetry with the Wikidata helpers and currently unused.
    """
    data = _get_record(gnd_id)
    if data is None:
        return ""
    labels = []
    for variant in data.get("variantName") or []:
        if isinstance(variant, dict):
            label = variant.get("label")
            if label:
                labels.append(str(label))
        elif variant:
            labels.append(str(variant))
    return ";".join(labels)


def get_base_type(gnd_id, lang="de", default_label=None):
    """Map the record's GND types onto a coarse base label (or None)."""
    data = _get_record(gnd_id)
    if data is None:
        return None
    types = set()
    for t in data.get("type") or []:
        types.add(str(t).rsplit("#", 1)[-1].rsplit("/", 1)[-1])
    for type_set, label in BASE_TYPE_TABLE:
        if types & type_set:
            return {"gid": gnd_id, "label": label}
    if default_label is not None:
        return {"gid": gnd_id, "label": default_label}
    return None


# Callable index enrichment functions (registered in
# pagefind_indexer.py as gnd_type/gnd_variants).

def type(node, attribute="data-gnd-entity", lang="de"):
    if attribute is None:
        raw = node.text
    else:
        raw = node[attribute]
    gid = normalize_gnd_id(raw)
    if gid is None:
        log.info(f"Couldn't find base type of {raw}")
        return ""
    base = get_base_type(gid, lang)
    if base is not None:
        return base["label"]
    log.info(f"Couldn't find base type of {gid}")
    return ""


def variants(node, attribute="data-gnd-entity", lang="de"):
    if attribute is None:
        raw = node.text
    else:
        raw = node[attribute]
    gid = normalize_gnd_id(raw)
    if gid is None:
        return ""
    return get_labels(gid, lang)
