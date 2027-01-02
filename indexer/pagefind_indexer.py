import asyncio
import json
import yaml
import logging
import os
import sys
import re
import argparse
import pathlib
import requests
from requests_ratelimiter import LimiterSession
from pagefind.index import PagefindIndex, IndexConfig
from bs4.element import Tag
from bs4 import BeautifulSoup
import difflib
from soupsieve import SelectorSyntaxError

try:
    from indexer import gnd
    from indexer.gnd import type as gnd_type, variants as gnd_variants
    from indexer.facets import german_date, normalize
    from indexer.segmenter import segment_sources
except ImportError:  # direct script execution (indexer/ on sys.path)
    import gnd
    from gnd import type as gnd_type, variants as gnd_variants
    from facets import german_date, normalize
    from segmenter import segment_sources

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
log = logging.getLogger(__name__)

default_include = ["**/*.htm", "**/*.html"]
data_attribute_prefix = "data-pagefind-"
DEFAULT_LANG = "de"
# Pagefind service config keys accepted in the top-level `pagefind:` section
# (pagefind.index.IndexConfig in 1.6.0). `output_path` is intentionally
# excluded: the output directory is controlled by `files.output` / -o.
PAGEFIND_CONFIG_KEYS = {
    "root_selector",
    "exclude_selectors",
    "force_language",
    "verbose",
    "logfile",
    "keep_index_url",
    "write_playground",
    "include_characters",
    "max_fragments",
}
WIKIDATA_ENDPOINT = "https://query.wikidata.org/sparql"
WIKIDATA_HEADERS = {
    "Accept": "application/sparql-results+json",
    "User-Agent": "PagefindExperimentalEnrich/0.0.1 (https://christianmahnke.de/) requests-python"
}

wikidata_cache = {}
warned_selectors = set()

class Page:
    def __init__(self, relative_path, filepath, content = None):
        self.relative_path= relative_path
        self.filepath = filepath
        if isinstance(content, list):
            self.contents = content
        else:
            self.contents = [content]

    def first(self):
        return self.contents[0]


def get_redirect_url(html_content):
    """
    Extracts the redirect URL from a meta refresh tag if present.
    """
    soup = BeautifulSoup(html_content, "html.parser")
    meta_refresh = soup.find("meta", attrs={"http-equiv": re.compile(r"^refresh$", re.I)})
    if meta_refresh and meta_refresh.has_attr("content"):
        content = meta_refresh["content"]
        # Matches url=... with or without quotes
        match = re.search(r'url\s*=\s*(?:["\'](.*?)["\']|([^;]+))', content, re.I)
        if match:
            url = match.group(1) if match.group(1) is not None else match.group(2).strip()
            return url
    return None


## Helper functions for index enrichment

def get_labels (qid, lang):
    if qid in wikidata_cache:
        if lang in wikidata_cache[qid] and "labels" in wikidata_cache[qid][lang]:
            return wikidata_cache[qid][lang]["labels"]
        else:
            wikidata_cache[qid][lang] = {}
    else:
        wikidata_cache[qid] = {}
        wikidata_cache[qid][lang] = {}

    uri = f"http://www.wikidata.org/entity/{qid}"
    query = f"""
    SELECT DISTINCT ?altLabel
    WHERE {{
      VALUES ?object {{ <{uri}> }}

      OPTIONAL {{
        ?object <http://www.w3.org/2000/01/rdf-schema#label> ?label .
        FILTER (lang(?label) = "{lang}")
      }}

      {{
        ?object <http://www.w3.org/2004/02/skos/core#altLabel> ?altLabel .
        FILTER (lang(?altLabel) = "{lang}" || lang(?altLabel) = "")
      }}
      UNION
      {{
        ?object <http://www.w3.org/2004/02/skos/core#altLabel> ?altLabel .
        FILTER (!langMatches(lang(?altLabel), "*"))
      }}
    }}
    """

    try:
        log.debug(f"Querying Wikidata for labels of {qid} in language '{lang}'")
        response = requests.get(WIKIDATA_ENDPOINT, params={"query": query}, headers=WIKIDATA_HEADERS)
        response.raise_for_status()

        data = response.json()
        alt_labels = []
        for binding in data["results"]["bindings"]:
            if "altLabel" in binding:
                alt_labels.append(binding["altLabel"]["value"])

        wikidata_cache[qid][lang]["labels"] = ";".join(alt_labels)
        return wikidata_cache[qid][lang]["labels"]

    except requests.exceptions.RequestException as e:
        print(f"Error querying Wikidata: {e}")
        return ""
    except json.JSONDecodeError:
        print("Error decoding JSON response from Wikidata.")
        return ""
    except Exception as e:
        print(f"An unexpected error occurred: {e}")
        return ""


def get_base_type(qid, lang = 'en', default_label = None):
    if qid in wikidata_cache:
        if lang in wikidata_cache[qid] and "base_type" in wikidata_cache[qid][lang]:
            return wikidata_cache[qid][lang]["base_type"]
        else:
            wikidata_cache[qid][lang] = {}
    else:
        wikidata_cache[qid] = {}
        wikidata_cache[qid][lang] = {}

    predefined_base_qids = [
        'Q5',          # Human (Person)
        'Q729',        # Animal
        'Q43229',      # Organization (Company, NGO, Government agency, etc.)
        'Q14897293',   # Fictional entity
        'Q16566827',   # Building (Structure, architectural work)
        'Q7397',       # Software
        'Q39670',      # Computer hardware
        'Q11446',      # Ship
        'Q11439',      # Aircraft (Plane, helicopter, etc.)
        'Q867018',     # Handicraft
        'Q11424',      # Film (Movie)
        'Q3305213',    # Painting
        'Q2431196',    # Musical work (Song, symphony, etc.)
        'Q1107',       # Sculpture
        'Q4985654',    # Video game
        'Q12645',      # Photograph
        'Q47461344',   # Literary work (Books, poems, etc.)
        'Q838948',     # Work of art (Broader than specific arts like Painting, Sculpture)
        'Q47154546',   # Creative work (Very broad, encompasses all artistic/literary works)
        'Q6671777',    # Structure

        'Q618123',     # Geographical feature (Mountain, river, lake, etc.)
        'Q56061',      # Geographic location (Place / Location - broader than geographical feature)
        'Q2695280',    # Technique (Specific procedure/skill, e.g., surgical technique)
        'Q1182586',    # Method (Systematic procedure, technique)
        'Q1190554',    # Event (Historical event, sports event, festival, etc.)
        'Q712534',     # Natural phenomenon (Earthquake, volcano, weather event)
        #'Q151885',     # Concept (Abstract ideas - use with caution, can be very broad)
    ]

    values_clause = " ".join([f"wd:{q}" for q in predefined_base_qids])

    sparql_query = f"""
    SELECT ?baseClass ?baseClassLabel ?directClass ?directClassLabel WHERE {{
      VALUES ?targetItem {{ wd:{qid} }}

      ?targetItem wdt:P31 ?directClass.
      ?targetItem wdt:P31/wdt:P279* ?baseClass.

      VALUES ?baseClassInList {{ {values_clause} }}
      FILTER (?baseClass = ?baseClassInList)

      SERVICE wikibase:label {{
        bd:serviceParam wikibase:language "{lang},en".
        ?baseClass rdfs:label ?baseClassLabel.
        ?directClass rdfs:label ?directClassLabel.
      }}
    }}
    LIMIT 1
    """

    try:
        response = session.get(WIKIDATA_ENDPOINT, headers=WIKIDATA_HEADERS, params={'query': sparql_query})
        response.raise_for_status()
        data = response.json()

        results = data.get('results', {}).get('bindings', [])

        if results:
            base_class_info = results[0]
            base_class_qid = base_class_info['baseClass']['value'].split('/')[-1]
            base_class_label = base_class_info['baseClassLabel']['value']

            if default_label is not None and base_class_label == "":
                base_class_label = default_label

            wikidata_cache[qid][lang]["base_type"] = {'qid': base_class_qid, 'label': base_class_label}
            return wikidata_cache[qid][lang]["base_type"]

        else:
            return None # No base class found from the predefined list

    except requests.exceptions.RequestException as e:
        print(f"Error making request to Wikidata for QID {qid}: {e}")
        return None
    except json.JSONDecodeError as e:
        print(f"Error decoding JSON response from Wikidata for QID {qid}: {e}")
        return None
    except Exception as e:
        print(f"An unexpected error occurred for QID {qid}: {e}")
        return None

# See https://searchfox.org/mozilla-central/source/devtools/shared/inspector/css-logic.js arround line 634
def generate_css_selector(node):
    def escape(selector):
        numeric_pattern = r"^(\d+).*$"
        if re.match(numeric_pattern, selector):
            selector = re.sub(numeric_pattern, lambda m: "".join(list(map(lambda c: "\\" + str(ord(c)), list(m.group(1))))), selector)
        for k, v in [(".", "\\."), (":", "\\:")]:
            selector = selector.replace(k, v)
        return selector

    if not isinstance(node, Tag):
        return None

    ancestors = node.find_parents()
    path_nodes = []
    for ancestor in reversed(ancestors):
        if ancestor.name != '[document]':
            path_nodes.append(ancestor)
    path_nodes.append(node)

    selector_parts: list[str] = []

    for i, current_node in enumerate(path_nodes):
        if not isinstance(current_node, Tag):
            continue

        part = current_node.name

        if current_node.has_attr('id') and current_node['id']:
            id = escape(current_node['id'])
            part += f"#{id}"
        elif current_node.has_attr('class') and current_node['class']:
            classes = list(map(lambda e: escape(e), current_node['class']))
            part += '.' + '.'.join(classes)

        if current_node.parent and current_node.name != 'html':
            siblings_of_same_type = [
                s for s in current_node.parent.children
                if isinstance(s, Tag) and s.name == current_node.name
            ]
            if len(siblings_of_same_type) > 1:
                try:
                    nth_index = siblings_of_same_type.index(current_node) + 1
                    part += f":nth-of-type({nth_index})"
                except ValueError:
                    pass
        selector_parts.append(part)

    full_selector = " > ".join(selector_parts)

    root_document = node.find_parent(None)
    if root_document:
        try:
            found_elements = root_document.select(full_selector)
        except SelectorSyntaxError as e:
            error_key = str(e).splitlines()[0]
            if error_key not in warned_selectors:
                warned_selectors.add(error_key)
                log.warning(f"Skipping malformed CSS selector '{full_selector}' for element '{node.name}': {e} (further identical warnings suppressed)")
            return None
        if len(found_elements) == 1 and found_elements[0] is node:
            return full_selector
        elif len(found_elements) > 1:
            return None
        else:
            return None
    return None

def sed_style_replace(string, pattern):
    if not (pattern.startswith('s') and len(pattern) >= 6 and pattern.endswith('g')):
        raise Exception(f"Malformed {pattern}")
    sep = pattern[1]
    if pattern.count(sep) != 3:
        raise Exception(f"Not a valid pattern {pattern}")
    search, _, rest = pattern[2:].partition(sep)
    replace, _, rest = rest.partition(sep)
    if not search or rest != 'g':
        raise Exception(f"Not a valid pattern {pattern}")
    replace = replace.replace("$", "\\")
    return re.sub(search, replace, string, count=0, flags=re.MULTILINE)

# Callable index enrichment functions

def extract(node, attribute = None, pattern = None, ignore_unchanged = False):
    if attribute is None:
        text = node.text
    elif node.has_attr(attribute):
        text = node[attribute]
    else:
        log.warning(f"Attribute {attribute} not set on {node.name}")
        text  = ""
    # BeautifulSoup implements the magic by default antipattern: class attributes are returned as list without providing symetric way to work around this.
    # Like an accesor without parsing. There is a genral setting `multi_valued_attributes=None`
    if isinstance(text, list):
        text = " ".join(text)

    if pattern is not None:
        replaced_text = sed_style_replace(text, pattern)
        if text == replaced_text and ignore_unchanged:
            replaced_text = ""
    else:
        replaced_text = text
    log.debug(f"Extracting node, attribute {attribute}, pattern {pattern}, result: '{text}'")
    return replaced_text

def type(node, attribute="data-wikidata-entity", lang = "en"):
    if attribute is None:
        qid = node.text
    else:
        qid = node[attribute]
    base = get_base_type(qid, lang)
    if base is not None:
        return base["label"]
    log.info(f"Couldn't find base type of {qid}")
    return ""

def variants(node, attribute="data-wikidata-entity", lang = "en"):
    if attribute is None:
        qid = node.text
    else:
        qid = node[attribute]
    return get_labels(qid, lang)

class ConfigError(Exception):
    """Raised for invalid multi-index config files (structure/name errors)."""


def _flatten_config_docs(docs):
    """Flatten loaded documents into an ordered list of per-index configs.

    Each document is either a single index config (legacy shape with
    `files:`/`content:`/`index:`) or a mapping with an `indexes:` list of
    such configs. Positions are preserved (document order, then list order).
    Raises ConfigError on mixing `indexes:` with top-level `files:`.
    """
    entries = []
    for doc in docs:
        if doc is None:
            continue  # empty YAML document (e.g. trailing ---)
        if not isinstance(doc, dict):
            raise ConfigError(f"configuration document must be a mapping, got {doc.__class__.__name__}")
        if "indexes" in doc:
            if "files" in doc:
                raise ConfigError("configuration document mixes 'indexes:' with top-level 'files:'; "
                                    "use one or the other (no inheritance)")
            raw_indexes = doc["indexes"]
            if not isinstance(raw_indexes, list) or not raw_indexes:
                raise ConfigError("'indexes:' must be a non-empty list of index configurations")
            for entry in raw_indexes:
                if not isinstance(entry, dict):
                    raise ConfigError("'indexes:' entries must be mappings")
                entries.append(entry)
        else:
            entries.append(doc)
    if not entries:
        raise ConfigError("configuration file contains no index configurations")
    return entries


def normalize_indexes(raw_entries):
    """Assign default names and validate uniqueness of per-index configs.

    Returns a list of (name, config) tuples in config order. Default name
    is `index-<n>` (1-based). Duplicate names raise ConfigError before any
    index is built.
    """
    named = []
    seen = set()
    for i, entry in enumerate(raw_entries, start=1):
        name = entry.get("name")
        if name is not None:
            if not isinstance(name, str) or not name.strip():
                raise ConfigError(f"index #{i}: 'name:' must be a non-empty string")
            name = name.strip()
        else:
            name = f"index-{i}"
        if name in seen:
            raise ConfigError(f"duplicate index name '{name}'; index names must be unique")
        seen.add(name)
        named.append((name, entry))
    return named


def load_all_configs(config_file):
    """Load all per-index configs from a YAML/JSON config file.

    YAML files may contain multiple documents (--- separated); each
    document is one full index config or contains an `indexes:` list.
    JSON files support the `indexes:` list form plus the legacy single
    config. Returns None (like load_config) on file/parse errors, printing
    the same messages. Raises ConfigError on structural problems.
    """
    _, ext = os.path.splitext(str(config_file))
    try:
        with open(config_file, 'r', encoding='utf-8') as f:
            if ext.lower() in ['.json', '.jsonc']:
                config = json.load(f)
                docs = [config]
            elif ext.lower() in ['.yaml', '.yml']:
                docs = list(yaml.safe_load_all(f))
            else:
                print(f"Error: Configuration file '{config_file}' must be JSON or YAML.")
                return None
            return _flatten_config_docs(docs)
    except FileNotFoundError:
        print(f"Error: Configuration file '{config_file}' not found.")
        return None
    except (json.JSONDecodeError, yaml.YAMLError) as e:
        print(f"Error parsing configuration file '{config_file}': {e}")
        return None


def load_config(config_file):
    """Backward-compatible wrapper: first index config of the file, or None.

    Existing single-index configs are returned unchanged. For multi-index
    files this returns only the first entry; use load_all_configs() to get
    every index.
    """
    try:
        entries = load_all_configs(config_file)
    except ConfigError:
        # Legacy behaviour: single-doc configs never raise here; structural
        # errors in new-style files surface via load_all_configs/main().
        # Mirror the old print-and-None contract for direct callers.
        entries = None
    if not entries:
        return None
    return entries[0]

def normalize_pagefind_config(raw):
    """
    Validate the optional top-level `pagefind:` section and return a
    PagefindIndex config dict (possibly empty). Unknown keys are warned
    about and dropped; `output_path` is rejected with a warning because
    the output directory is owned by `files.output` / -o. Absent section
    (old configs) yields {} — identical behaviour to before.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        # NOTE: `type` is shadowed by the Wikidata enrichment function in
        # this module; use the class name directly instead of type(raw).
        log.warning(f"Ignoring 'pagefind' config section of unexpected type {raw.__class__.__name__}, expected a mapping")
        return {}
    normalized = {}
    for key, value in raw.items():
        if key == "output_path":
            log.warning("Ignoring 'pagefind.output_path': use 'files.output' (or -o) to control the output directory")
            continue
        if key not in PAGEFIND_CONFIG_KEYS:
            log.warning(f"Ignoring unknown 'pagefind' config key '{key}'")
            continue
        normalized[key] = value
    return normalized

def create_file_list(source_dir, include, exclude = None, ignore = None):
    patterns = []
    if ignore is not None:
        if isinstance(ignore, str):
            ignore = [ignore]
        for i in ignore:
            patterns.append(re.compile(i))
    index_files = {}
    for root, _, files in os.walk(source_dir):
        for file in files:
            index = False
            filepath = os.path.join(root, file)
            relative_path = os.path.relpath(filepath, source_dir)
            for incl in include:
                if pathlib.PurePath(relative_path).match(incl):
                    index = True
                    break
            if not index:
                continue
            if exclude is not None:
                for excl in exclude:
                    if pathlib.PurePath(relative_path).full_match(excl):
                        log.debug(f"Excluding {relative_path} (Pattern '{excl}')")
                        index = False
                        break
            if not index:
                continue
            if patterns:
                with open(filepath, 'r', encoding='utf-8') as f:
                    contents = f.read()
                    for pattern in patterns:
                        if pattern.search(contents):
                            log.debug(f"Excluding {relative_path} based on content {pattern.pattern}")
                            index = False
                            break

            if index:
                log.debug(f"Including {relative_path}")
                index_files[relative_path] = filepath

    return index_files

def preprocess_html_file(filepath, config, entities_alias_maps=None):
    def expand_args(args, ctx):
        if isinstance(args, dict):
            return dict(map(lambda i: (i[0], i[1].format(**ctx)) , args.items()))
        elif isinstance(args, list):
            return list(map(lambda e: e.format(**ctx), args))
        else:
            return args.format(**ctx)

    def add_meta(element, attr = "meta", field = "", field_def = None, ctx=None, skip_empty = False):
        #if (any(map(content.__contains__, [",", "'", "\""]))):
        #    log.warning(f"Unknown selector definition type for '{key}': {type(selectors_def)}. Skipping.")
        if isinstance(field_def, dict):
            value_def = list(field_def.values())[0]
            if isinstance(value_def, dict):
                additional_attr = f"{data_attribute_prefix}{attr}-{field}"
                if element.has_attr(additional_attr):
                    log.warning(f"Attribute '{additional_attr}' already set on element '{element.name}', skipping")
                    return
                if "function" in value_def:
                    try:
                        if "args" in value_def:
                            if ctx is not None:
                                args = expand_args(value_def["args"], ctx)
                            else:
                                args = value_def["args"]
                            if "args" in value_def and isinstance(args, dict):
                                function_result = globals()[value_def["function"]](element, **args)
                            elif "args" in value_def and isinstance(args, list):
                                function_result = globals()[value_def["function"]](element, *args)
                            else:
                                function_result = globals()[value_def["function"]](element, args)
                            log.debug(f"Called {value_def["function"]} with args {args}")
                        else:
                            function_result = globals()[value_def["function"]](element)
                    except Exception as e:
                        log.error(f"Error calling enrichment function '{value_def["function"]}' for field '{field}' on element '{element.name}': {e}")
                        function_result = None

                    if function_result is None or (skip_empty and function_result == ""):
                        log.debug(f"Skipping empty or invalid result for attribute '{attr}' (target '{additional_attr}'), field '{field}', call '{value_def}'")
                    else:
                        log.debug(f"Got result for attribute '{attr}' (target '{additional_attr}'), field '{field}', call '{value_def}':\n{function_result}")
                        if attr == "filter" and entities_alias_maps and isinstance(function_result, str):
                            function_result = entities_alias_maps.get(field, {}).get(function_result, function_result)
                        element[additional_attr] = function_result
                        attr_val = f"{field}[{additional_attr}]"
                else:
                    log.warning(f"Unsupported dict value definition {value_def} ")
            else:
                attr_val = field + value_def
        else:
            attr_val = field
        target_attr = data_attribute_prefix + attr
        if element.has_attr(target_attr):
            value = f"{element[target_attr]}, {attr_val}"
            element[target_attr] = value
            log.debug(f"Updated attribute '{target_attr}' with value '{value}'")
        else:
            try:
                element[target_attr] = attr_val
                log.debug(f"Added attribute '{target_attr}' with value '{attr_val}'")
            except NameError:
                log.debug(f"Ignoring unset value for {attr}")
                pass

    def add_attr(element, attr, field_def):
        if isinstance(field_def, str):
            element[data_attribute_prefix + attr] = ""
        elif isinstance(field_def, dict):
            value_def = list(field_def.values())[0]
            if isinstance(value_def, dict):
                if "function" in value_def:
                    try:
                        if "args" in value_def and isinstance(value_def["args"], dict):
                            attr_val = globals()[value_def["function"]](element, **value_def["args"])
                        elif "args" in value_def and isinstance(value_def["args"], list):
                            attr_val = globals()[value_def["function"]](element, *value_def["args"])
                        else:
                            attr_val = globals()[value_def["function"]](element)
                    except Exception as e:
                        log.error(f"Error calling enrichment function '{value_def["function"]}' for attribute '{attr}' on element '{element.name}': {e}")
                        return
                else:
                    log.warning(f"Unsupported dict value definition {value_def} ")
            else:
                attr_val = value_def
            element[data_attribute_prefix + attr] = attr_val


    def add_title(element, field_def, ctx=None):
        # Explicit sub-result titles (Pagefind 1.6.0): sets
        # data-pagefind-title to the extracted value. Pagefind uses the
        # element's id as the sub-result URL fragment; elements without an
        # id still get the attribute (harmless, matches Pagefind contract).
        # Selector-def syntax mirrors meta/filter: plain string = text,
        # {"sel": "[attr]"} = attribute value, {"sel": {function...}} =
        # enrichment function result. Config value wins over a pre-existing
        # attribute (like body/weight); empty/None function results are
        # skipped so they don't clobber hand-authored titles.
        target = data_attribute_prefix + "title"
        if isinstance(field_def, str):
            element[target] = element.text
        elif isinstance(field_def, dict):
            value_def = list(field_def.values())[0]
            if isinstance(value_def, dict):
                if "function" in value_def:
                    try:
                        if "args" in value_def:
                            if ctx is not None:
                                args = expand_args(value_def["args"], ctx)
                            else:
                                args = value_def["args"]
                            if "args" in value_def and isinstance(args, dict):
                                result = globals()[value_def["function"]](element, **args)
                            elif "args" in value_def and isinstance(args, list):
                                result = globals()[value_def["function"]](element, *args)
                            else:
                                result = globals()[value_def["function"]](element, args)
                        else:
                            result = globals()[value_def["function"]](element)
                    except Exception as e:
                        log.error(f"Error calling enrichment function '{value_def['function']}' for title on element '{element.name}': {e}")
                        return
                    if result is None or result == "":
                        return
                    element[target] = result
                else:
                    log.warning(f"Unsupported dict value definition {value_def} ")
            elif isinstance(value_def, str) and value_def.startswith("[") and value_def.endswith("]"):
                attr_name = value_def[1:-1]
                if element.has_attr(attr_name):
                    v = element[attr_name]
                    element[target] = " ".join(v) if isinstance(v, list) else v
                else:
                    log.warning(f"Attribute {attr_name} not set on {element.name}")
            else:
                element[target] = str(value_def)


    with open(filepath, 'r', encoding='utf-8') as f:
        soup = BeautifulSoup(f, 'html.parser')
    #if logging.DEBUG >= log.level:
    #    initial_html_content = str(soup)
    lang_tag = soup.select("html[lang]")
    #if lang_tag is not None or len(lang_tag) >= 1 and "lang" in lang_tag[0]:
    try:
        lang = lang_tag[0]["lang"]
        log.info(f"Procesing {filepath}, language {lang}")
    #else:
    except (IndexError, ValueError):
        log.warning(f"Lang tag not found for {filepath}, setting to {DEFAULT_LANG}")
        lang = DEFAULT_LANG

    for key, selectors_def in config.items():
        data_attribute_key = data_attribute_prefix + key


        if isinstance(selectors_def, str):
            selectors = [selectors_def]
        elif isinstance(selectors_def, list):
            selectors = selectors_def
        elif isinstance(selectors_def, dict):

            if key in ["meta", "default-meta", "filter", "sort"]:

                for sub_key, sub_selector in selectors_def.items():
                    log.debug(f"Procesing {sub_key} with {sub_selector}")
                    if isinstance(sub_selector, str):
                        sub_selectors = [sub_selector]
                    elif isinstance(sub_selector, dict):
                        raise Exception("Wrong datatype, use list instead of dict")
                    else:
                        sub_selectors = sub_selector
                    for selector in sub_selectors:
                        if isinstance(selector, str):
                            sel = selector
                        elif isinstance(selector, dict):
                            sel = list(selector.keys())[0]
                        elements = soup.select(sel)
                        for element in elements:
                            skip_empty = False
                            if key == "filter":
                                skip_empty = True
                            add_meta(element, key, sub_key, selector, {"lang": lang}, skip_empty)
            continue
        else:
            log.warning(f"Unknown selector definition type for '{key} and dict, maybe selectors need to be given as lsit?': {type(selectors_def)}. Skipping.")
            continue

        if not isinstance(selectors_def, dict):
            log.debug(f"Procesing {key} with {selectors_def}")
            for sub_key in selectors:
                if isinstance(sub_key, str):
                    selector = sub_key
                elif isinstance(sub_key, dict):
                    selector = list(sub_key.keys())[0]
                elements = soup.select(selector)
                for element in elements:
                    if key == "body":
                        element[data_attribute_key] = ""
                    elif key == "title":
                        add_title(element, sub_key, {"lang": lang})
                    elif key in ["ignore", "weight", "index-attrs"]:
                        add_attr(element, key, sub_key)
                    else:
                        log.warning(f"Unhandled '{key}'!")
                        element[key] = ""

    modified_html_content = str(soup)
    #if logging.DEBUG >= log.level:
    #    result = difflib.unified_diff(initial_html_content, modified_html_content)
    #    diff = ''.join(map(str, result))
    #    log.debug(f"HTML after processing:\n{diff}")
    log.debug(f"HTML after processing:\n{modified_html_content}")
    return modified_html_content

def _collect_facet_counts(contents):
    """Count facet values across final page contents.

    Handles both forms Pagefind understands:
    - `data-pagefind-filter-<key>="value"` attributes (preprocessor output)
    - `data-pagefind-filter="<key>"` content capture (segmented pages):
      the attribute value is the facet key, the element text is the value;
      `"<key>:<value>"` inline form is also recognised. Declaration
      lists (`key[attr], …` on body elements) are ignored.
    """
    from collections import Counter

    counts: dict[str, Counter] = {}
    for page in contents:
        soup = BeautifulSoup(page.first(), "html.parser")
        for el in soup.find_all(True):
            for attr, val in el.attrs.items():
                if isinstance(val, list):
                    val = " ".join(val)
                if attr.startswith("data-pagefind-filter-"):
                    key = attr[len("data-pagefind-filter-"):]
                    counts.setdefault(key, Counter())[str(val)] += 1
                elif attr == "data-pagefind-filter":
                    spec = str(val).strip()
                    if ":" in spec and "[" not in spec.split(":", 1)[0]:
                        key, value = spec.split(":", 1)
                        counts.setdefault(key.strip(), Counter())[value.strip()] += 1
                    elif re.fullmatch(r"[A-Za-z0-9_-]+", spec):
                        value = el.get_text().strip()
                        if value:
                            counts.setdefault(spec, Counter())[value] += 1
    return counts


def _load_entities_table(entities_path):
    """Load a facets entities table -> (authorities, alias_maps).

    Table shape: {key: {canonical: {aliases?, authority?, id?, uri?, wikidata?}}}."""
    authorities: dict[str, dict] = {}
    alias_maps: dict[str, dict[str, str]] = {}
    if not entities_path:
        return authorities, alias_maps
    table = yaml.safe_load(pathlib.Path(entities_path).read_text()) or {}
    for key, entries in table.items():
        alias_to_canonical = {}
        for canonical, entry in (entries or {}).items():
            authorities.setdefault(key, {})[canonical] = entry
            for alias in entry.get("aliases", [canonical]):
                alias_to_canonical[alias] = canonical
        alias_maps[key] = alias_to_canonical
    return authorities, alias_maps


def _write_facets_sidecar(contents, output_dir, facets_config):
    """Write <output_dir>/facets.json (opt-in via facets.sidecar)."""
    counts = _collect_facet_counts(contents)
    authorities, alias_maps = _load_entities_table((facets_config or {}).get("entities"))
    for key, alias_to_canonical in alias_maps.items():
        if key in counts:
            folded = counts[key].__class__()
            for value, count in counts[key].items():
                folded[alias_to_canonical.get(value, value)] += count
            counts[key] = folded

    def facet_entry(key, value, count):
        entry = {"value": value, "count": count}
        auth = authorities.get(key, {}).get(value, {})
        if auth.get("uri"):
            entry["authority"] = auth.get("authority", "")
            entry["id"] = auth.get("id", "")
            entry["uri"] = auth["uri"]
        if auth.get("wikidata"):
            entry["wikidata"] = auth["wikidata"]
        return entry

    facets_data = {
        key: [
            facet_entry(key, value, count)
            for value, count in sorted(counts[key].items(), key=lambda kv: (-kv[1], kv[0]))
        ]
        for key in sorted(counts)
    }
    pathlib.Path(output_dir).mkdir(parents=True, exist_ok=True)
    out = pathlib.Path(output_dir) / "facets.json"
    out.write_text(json.dumps(facets_data, ensure_ascii=False, indent=1) + "\n")
    log.info(f"Facets sidecar written to '{out}'")


async def index(contents, output_dir, url_handling = "default", pagefind_config = None, facets_config = None):
    # keep_index_url=true keeps the /index.html suffix in result URLs; the
    # default (absent/false) preserves the historical stripping below.
    keep_index_url = bool((pagefind_config or {}).get("keep_index_url"))
    # Internal injection (post-normalization): the resolved output dir is
    # also stored as the service config's output_path so that the context
    # manager's exit write (write_files() with no args) targets the same
    # directory instead of the binary default ./pagefind. User-facing
    # `pagefind.output_path` remains rejected by normalize_pagefind_config;
    # this key is only set here, from files.output/-o resolution.
    service_config = {**(pagefind_config or {}), "output_path": str(output_dir)}
    async with PagefindIndex(config=service_config) as index:
        processed_files_count = 0
        for page in contents:
            relative_path = page.relative_path
            filepath = page.filepath
            content = page.first()

            url = f"/{relative_path}"
            if url_handling == "redirect":
                redirect_url = get_redirect_url(content)
                if redirect_url:
                    log.debug(f"Using meta refresh URL '{redirect_url}' for {relative_path}")
                    url = redirect_url
                else:
                    log.debug(f"No meta refresh URL found for {relative_path}, using default '{url}'")
            # Use the canonical form of internal URLs, GitHub Pages (and most servers)
            # serve 'index.html' files without the file name. Skipped when
            # pagefind.keep_index_url is true (Pagefind then keeps the suffix itself).
            if not keep_index_url and url.endswith("/index.html"):
                url = url[:-len("index.html")]

            try:
                await index.add_html_file(url=url, content=content, source_path=filepath)
                processed_files_count += 1

            except Exception as e:
                log.error(f"Error processing file {filepath}: {e}")

        log.info(f"Processed {processed_files_count} HTML files.")

        log.info(f"Writing Pagefind index to '{output_dir}'...")
        await index.write_files(output_path=output_dir)
        log.info("Pagefind indexing complete!")

    if facets_config and facets_config.get("sidecar"):
        _write_facets_sidecar(contents, output_dir, facets_config)

def _require_mapping(value, label):
    """Section guard (failures-only strictness): `files`/`content`/`index`
    must be mappings. None/list/str/int configs fail today in both impls
    (crash or garbage), so rejecting them symmetrically breaks nothing that
    currently builds."""
    if not isinstance(value, dict):
        raise ConfigError(f"'{label}:' section must be a mapping")
    return value


def _path_value(value, label):
    """Validate a source/output path value. None means 'absent' (caller
    falls back). Non-string or empty/whitespace-only strings are rejected:
    they previously produced garbage dirs ('' / 'pagefind' / 'null')."""
    if value is None:
        return None
    # pathlib.Path from argparse is accepted (CLI values); YAML values must
    # be plain strings.
    if isinstance(value, pathlib.Path):
        value = str(value)
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"'{label}' must be a non-empty string path")
    return value


def normalize_sources(value):
    """Normalize the optional `sources:` section (generic segmenter inputs).

    None/absent -> []. Each entry: {dir (required), mapping?, records?,
    exclude?}. Raises ConfigError on malformed shapes (failures-only
    strictness, mirroring _require_mapping)."""
    if value is None:
        return []
    if not isinstance(value, list):
        raise ConfigError("'sources:' must be a list of mappings")
    out = []
    for entry in value:
        if not isinstance(entry, dict):
            raise ConfigError("'sources:' entries must be mappings")
        dir_value = _path_value(entry.get("dir"), "sources.dir")
        if dir_value is None:
            raise ConfigError("sources entry requires 'dir'")
        exclude = entry.get("exclude") or []
        if not isinstance(exclude, list) or not all(isinstance(x, str) for x in exclude):
            raise ConfigError("'sources.exclude' must be a list of strings")
        out.append({
            "dir": dir_value,
            "mapping": _path_value(entry.get("mapping"), "sources.mapping"),
            "records": entry.get("records") is True,
            "exclude": list(exclude),
        })
    return out


def normalize_facets_config(value):
    """Normalize the optional `facets:` section (sidecar export).

    None/absent -> None. {sidecar: bool, entities?: <yaml path>}."""
    if value is None:
        return None
    cfg = _require_mapping(value, "facets")
    return {
        "sidecar": cfg.get("sidecar") is True,
        "entities": _path_value(cfg.get("entities"), "facets.entities"),
    }


def resolve_index(config, cli_source=None, cli_output=None, apply_cli=True):
    """Resolve one index config into concrete run parameters (pure).

    Precedence (fixed vs the historical config-first bug): CLI flag >
    `files.source`/`files.output` > default (`<source>/pagefind`).
    `apply_cli=False` ignores cli_source/cli_output (used for all but the
    first selected index in multi-index runs). All paths returned as str.
    Paths stay cwd-relative, exactly as before.

    Sources-only indexes (no `files:`/`content:`/`index:` sections at
    all) resolve from their `sources:` entries alone: `source_dir` is
    the first entry's dir (log/playground-warning anchor only — no HTML
    scan happens), and the output directory is required explicitly
    (`-o`; a `files.output` cannot exist without `files:`). The
    relaxation is all-or-nothing: if any HTML section is present the
    historical validation below runs unchanged.

    Returns a dict: source_dir, output_dir, include, exclude, ignore,
    url_handling, pagefind_config, index_config, html_source.
    Raises ConfigError if the entry lacks required sections or no source
    can be resolved.
    """
    if not isinstance(config, dict) or "files" not in config:
        # Sources-only branch: none of the HTML sections present. Any
        # partial presence falls through to the historical errors below.
        if isinstance(config, dict) and "content" not in config and "index" not in config:
            sources = normalize_sources(config.get("sources"))
            if not sources:
                raise ConfigError(
                    "No file section in config! (a sources-only index requires a non-empty 'sources:' section)"
                )
            if apply_cli and cli_output is not None:
                output_dir = _path_value(cli_output, "output (-o/--output)")
            else:
                raise ConfigError(
                    "sources-only index requires an explicit output directory "
                    "(set -o/--output; there is no files.source to default from)"
                )
            url_handling = config.get("url_handling", "default")
            if url_handling not in ["default", "redirect"]:
                log.warning(f"Unknown url_handling option '{url_handling}', falling back to 'default'")
                url_handling = "default"
            return {
                "source_dir": sources[0]["dir"],
                "output_dir": output_dir,
                "include": None,
                "exclude": None,
                "ignore": None,
                "url_handling": url_handling,
                "pagefind_config": normalize_pagefind_config(config.get("pagefind")),
                "index_config": {},
                "sources": sources,
                "facets_config": normalize_facets_config(config.get("facets")),
                "html_source": False,
            }
        raise ConfigError("No file section in config!")
    files_cfg = _require_mapping(config["files"], "files")

    if apply_cli and cli_source is not None:
        source_dir = _path_value(cli_source, "source (-s/--source)")
    else:
        source_dir = _path_value(files_cfg.get("source"), "files.source")
    if source_dir is None:
        raise ConfigError("No source directory configured (set files.source or -s/--source)")

    if apply_cli and cli_output is not None:
        output_dir = _path_value(cli_output, "output (-o/--output)")
    else:
        output_dir = _path_value(files_cfg.get("output"), "files.output")
    if output_dir is None:
        output_dir = os.path.join(source_dir, "pagefind")

    include = files_cfg.get("include", default_include)
    exclude = files_cfg.get("exclude")

    # Historical behaviour: `config["content"]["ignore"]` KeyErrors when the
    # content section is missing. Preserve that failure mode here (it is
    # per-index now) by indexing directly; a null/non-mapping content fails
    # symmetrically via _require_mapping instead of Py-silent/TS-crash.
    if "content" not in config:
        raise KeyError("content")
    content_cfg = _require_mapping(config["content"], "content")
    ignore = content_cfg.get("ignore")

    url_handling = config.get("url_handling", "default")
    if url_handling not in ["default", "redirect"]:
        log.warning(f"Unknown url_handling option '{url_handling}', falling back to 'default'")
        url_handling = "default"

    if "index" not in config:
        raise ConfigError("No index section in config!")
    index_config = _require_mapping(config["index"], "index")

    return {
        "source_dir": source_dir,
        "output_dir": output_dir,
        "include": include,
        "exclude": exclude,
        "ignore": ignore,
        "url_handling": url_handling,
        "pagefind_config": normalize_pagefind_config(config.get("pagefind")),
        "index_config": index_config,
        "sources": normalize_sources(config.get("sources")),
        "facets_config": normalize_facets_config(config.get("facets")),
        "html_source": True,
    }


def select_indexes(named, requested):
    """Filter (name, config) pairs by requested --index names (config order).

    requested=None selects all. Unknown names raise ConfigError listing
    the available names. Duplicate requests are de-duplicated.
    """
    if not requested:
        return list(named)
    available = [name for name, _ in named]
    for req in requested:
        if req not in available:
            raise ConfigError(
                f"unknown index '{req}'; available indexes: {', '.join(available)}")
    wanted = set(requested)
    return [(name, cfg) for name, cfg in named if name in wanted]


def main():
    if sys.version_info[0] < 3 or sys.version_info[1] < 13:
        raise Exception("Must be using Python 3.13")

    parser = argparse.ArgumentParser(description='Index page', add_help=False, formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    parser.add_argument('-s', '--source', type=pathlib.Path, help='The source directory containing HTML files to be indexed',)
    parser.add_argument('-c', '--config', type=pathlib.Path, help='File containing configuration (JSON or YAML)', required=True)
    parser.add_argument("-o", "--output", type=pathlib.Path, help="The directory where Pagefind will write its index files. Defaults to a 'pagefind' subdirectory within the source directory.")
    parser.add_argument("--index", action="append", default=None, metavar="NAME",
                        help="Build only the named index (repeatable). With multiple indexes in the config, "
                             "omitting this builds all of them. -o/-s apply to the first selected index only.")
    parser.add_argument("-l", "--limit", type=int, help="The maximum number of requests per second", default=1)
    parser.add_argument("-d", "--debug", action="store_true", help="Enable debug logging")
    parser.add_argument("-h", "--help", action="help", help="Show help")
    args = parser.parse_args()

    return run(args)


def _is_path_inside(child, parent):
    """True if `child` is `parent` itself or nested under it (both str paths,
    compared as posix-style relative segments; cwd-relative respected)."""
    def norm(p):
        return os.path.normpath(p)
    c, par = norm(child), norm(parent)
    return c == par or c.startswith(par + os.sep)


def run(args):
    if args.debug:
        logging.basicConfig(level=logging.DEBUG)

    try:
        raw_entries = load_all_configs(args.config)
        if raw_entries is None:
            raise Exception("Failed to load config!")
        named = normalize_indexes(raw_entries)
        selected = select_indexes(named, args.index)
    except ConfigError as e:
        # Unknown --index is a usage error (argparse-style exit 2);
        # structural config errors abort before anything is built.
        if args.index and "unknown index" in str(e):
            parser_error = str(e)
            print(f"pagefind-indexer: error: {parser_error}", file=sys.stderr)
            return 2
        raise Exception(str(e)) from e

    global session
    session = LimiterSession(per_second=args.limit)
    # GND lookups honor the same --limit (its session defaults to 1/s).
    gnd.set_rate_limit(args.limit)

    # Resolve every selected index up front: structural errors (missing
    # sections, bad paths) abort before any output is written. Per-index
    # build failures below still continue with the remaining indexes.
    resolved_by_name = []
    try:
        for pos, (name, config) in enumerate(selected):
            is_first = pos == 0
            if not is_first and (args.output is not None or args.source is not None):
                log.warning(f"CLI -o/-s apply to the first selected index ('{selected[0][0]}') only; "
                            f"index '{name}' uses its configured paths")
            resolved = resolve_index(config, cli_source=args.source, cli_output=args.output,
                                     apply_cli=is_first)
            resolved_by_name.append((name, resolved))
    except (ConfigError, KeyError) as e:
        raise Exception(str(e)) from e

    # Duplicate *resolved* output warning (covers shared defaults such as
    # two indexes on one source, and -o colliding with files.output).
    seen_outputs = {}
    for name, resolved in resolved_by_name:
        out = resolved["output_dir"]
        if out in seen_outputs:
            log.warning(f"Indexes '{seen_outputs[out]}' and '{name}' share output directory "
                        f"'{out}'; the later build will overwrite the earlier one")
        else:
            seen_outputs[out] = name

    built = []
    failed = []
    for name, resolved in resolved_by_name:
        source_dir = resolved["source_dir"]
        output_dir = resolved["output_dir"]
        # Warn-only: output inside source is legitimate (e.g. <source>/pagefind,
        # docs/index) and frozen configs rely on it; only the playground
        # emits HTML that a later run would self-index.
        if ((resolved["pagefind_config"] or {}).get("write_playground")
                and _is_path_inside(output_dir, source_dir)):
            log.warning(f"[{name}] Output directory '{output_dir}' is inside source '{source_dir}' "
                        f"with write_playground enabled; playground HTML may be indexed on a later run")
        try:
            log.info(f"[{name}] Starting Pagefind indexing for '{source_dir}'...")
            log.info(f"[{name}] Output directory: '{output_dir}'")
            log.info(f"Using configuration from: '{args.config}'")
            log.info(f"[{name}] URL handling strategy: '{resolved['url_handling']}'")

            _facets_cfg = resolved.get("facets_config") or {}
            _auth, alias_maps = _load_entities_table(_facets_cfg.get("entities"))
            pages = []
            if resolved.get("html_source", True):
                file_list = create_file_list(source_dir, resolved["include"],
                                             resolved["exclude"], resolved["ignore"])
                for relative_path, filepath in file_list.items():
                    try:
                        pages.append(Page(relative_path, filepath,
                                          preprocess_html_file(filepath, resolved["index_config"],
                                                               entities_alias_maps=alias_maps or None)))
                    except Exception as e:
                        log.error(f"Error preprocessing file {filepath}: {e}")
            for entry in resolved.get("sources") or []:
                try:
                    for segmented_rel, segmented_path, segmented_html in segment_sources(
                            [entry], output_dir, entities_alias_maps=alias_maps or None):
                        pages.append(Page(segmented_rel, segmented_path, segmented_html))
                except Exception as e:
                    log.error(f"[{name}] Error segmenting source '{entry.get('dir')}': {e}")
            asyncio.run(index(pages, output_dir, resolved["url_handling"],
                              resolved["pagefind_config"],
                              facets_config=resolved.get("facets_config")))
            built.append(name)
        except Exception as e:
            failed.append(name)
            log.error(f"Index '{name}' failed: {e}")

    if built:
        log.info(f"Built {len(built)} index(es): {', '.join(built)}")
    if failed:
        log.error(f"Failed {len(failed)} index(es): {', '.join(failed)}")
        return 1
    return 0


if __name__ == "__main__":
    try:
        print("Starting indexer")
        sys.exit(main() or 0)
    except KeyboardInterrupt:
        log.info("Indexer stopped by user (Ctrl+C).")
