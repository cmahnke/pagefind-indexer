import { log, printErr } from "./log.js";
import type { EnrichmentNode } from "./types.js";

/**
 * Mirror of the Wikidata helpers in indexer/wikidata.py (and the duplicated
 * copies in indexer/pagefind_indexer.py). NOTE: the Python `type` enrichment
 * shadows the builtin; here it is exported as `typeFn` (and aliased as
 * `type` via a separate export assignment in enrichments.ts — see there).
 *
 * The Python code performs synchronous HTTP with a module-level
 * LimiterSession. Node's fetch is async, so these helpers are async. The
 * preprocessor awaits enrichment functions, so observable behaviour (cache
 * contents, returned strings, error handling) matches.
 */

export const WIKIDATA_ENDPOINT = "https://query.wikidata.org/sparql";
export const WIKIDATA_HEADERS: Record<string, string> = {
  Accept: "application/sparql-results+json",
  // NOTE: Python sends "... requests-python"; kept identical for parity —
  // Wikidata only checks that a descriptive UA is present.
  "User-Agent":
    "PagefindExperimentalEnrich/0.0.1 (https://christianmahnke.de/) requests-python",
};

interface BaseType {
  qid: string;
  label: string;
}

type CacheEntry = {
  labels?: string;
  base_type?: BaseType;
};

export const wikidataCache: Record<string, Record<string, CacheEntry>> = {};

let sessionPerSecond = 1;
let lastRequestAt = 0;
let requestQueue: Promise<unknown> = Promise.resolve();

/** Mirror of wikidata.set_rate_limit(). */
export function setRateLimit(perSecond: number): void {
  sessionPerSecond = perSecond;
}

export function getRateLimit(): number {
  return sessionPerSecond;
}

/** Test hook: clear the module-level cache (Python tests do the same). */
export function clearWikidataCache(): void {
  for (const k of Object.keys(wikidataCache)) delete wikidataCache[k];
}

/** Async limiter: at most `sessionPerSecond` requests started per second, FIFO. */
function rateLimited<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    if (sessionPerSecond > 0) {
      const now = Date.now();
      const minInterval = 1000 / sessionPerSecond;
      const wait = Math.max(0, lastRequestAt + minInterval - now);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastRequestAt = Date.now();
    }
    return fn();
  };
  const result = requestQueue.then(run, run);
  // Keep the chain alive without producing unhandled rejections.
  requestQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function sparqlGet(query: string): Promise<unknown> {
  const url = `${WIKIDATA_ENDPOINT}?query=${encodeURIComponent(query)}`;
  return rateLimited(async () => {
    const response = await fetch(url, { headers: WIKIDATA_HEADERS });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    const data: unknown = await response.json();
    return data;
  });
}

export async function getLabels(qid: string, lang: string): Promise<string> {
  if (qid in wikidataCache) {
    const byLang = wikidataCache[qid]!;
    if (lang in byLang && byLang[lang]!.labels !== undefined) {
      return byLang[lang]!.labels;
    }
    byLang[lang] = {};
  } else {
    wikidataCache[qid] = { [lang]: {} };
  }

  const uri = `http://www.wikidata.org/entity/${qid}`;
  const query = `
    SELECT DISTINCT ?altLabel
    WHERE {
      VALUES ?object { <${uri}> }

      OPTIONAL {
        ?object <http://www.w3.org/2000/01/rdf-schema#label> ?label .
        FILTER (lang(?label) = "${lang}")
      }

      {
        ?object <http://www.w3.org/2004/02/skos/core#altLabel> ?altLabel .
        FILTER (lang(?altLabel) = "${lang}" || lang(?altLabel) = "")
      }
      UNION
      {
        ?object <http://www.w3.org/2004/02/skos/core#altLabel> ?altLabel .
        FILTER (!langMatches(lang(?altLabel), "*"))
      }
    }
    `;

  try {
    log.debug(`Querying Wikidata for labels of ${qid} in language '${lang}'`);
    const data = (await sparqlGet(query)) as {
      results: { bindings: Array<Record<string, { value: string }>> };
    };
    const altLabels: string[] = [];
    for (const binding of data.results.bindings) {
      if ("altLabel" in binding) {
        altLabels.push(binding.altLabel.value);
      }
    }
    wikidataCache[qid]![lang]!.labels = altLabels.join(";");
    return wikidataCache[qid]![lang]!.labels;
  } catch (e) {
    if (e instanceof SyntaxError) {
      printErr("Error decoding JSON response from Wikidata.");
    } else {
      printErr(`Error querying Wikidata: ${String(e)}`);
    }
    return "";
  }
}

const PREDEFINED_BASE_QIDS = [
  "Q5", // Human (Person)
  "Q729", // Animal
  "Q43229", // Organization (Company, NGO, Government agency, etc.)
  "Q14897293", // Fictional entity
  "Q16566827", // Building (Structure, architectural work)
  "Q7397", // Software
  "Q39670", // Computer hardware
  "Q11446", // Ship
  "Q11439", // Aircraft (Plane, helicopter, etc.)
  "Q867018", // Handicraft
  "Q11424", // Film (Movie)
  "Q3305213", // Painting
  "Q2431196", // Musical work (Song, symphony, etc.)
  "Q1107", // Sculpture
  "Q4985654", // Video game
  "Q12645", // Photograph
  "Q47461344", // Literary work (Books, poems, etc.)
  "Q838948", // Work of art (Broader than specific arts like Painting, Sculpture)
  "Q47154546", // Creative work (Very broad, encompasses all artistic/literary works)
  "Q6671777", // Structure
  "Q618123", // Geographical feature (Mountain, river, lake, etc.)
  "Q56061", // Geographic location (Place / Location - broader than geographical feature)
  "Q2695280", // Technique (Specific procedure/skill, e.g., surgical technique)
  "Q1182586", // Method (Systematic procedure, technique)
  "Q1190554", // Event (Historical event, sports event, festival, etc.)
  "Q712534", // Natural phenomenon (Earthquake, volcano, weather event)
  //'Q151885',     // Concept (Abstract ideas - use with caution, can be very broad)
];

export async function getBaseType(
  qid: string,
  lang = "en",
  defaultLabel: string | null = null,
): Promise<BaseType | null> {
  if (qid in wikidataCache) {
    const byLang = wikidataCache[qid]!;
    if (lang in byLang && byLang[lang]!.base_type !== undefined) {
      return byLang[lang]!.base_type;
    }
    byLang[lang] = {};
  } else {
    wikidataCache[qid] = { [lang]: {} };
  }

  const valuesClause = PREDEFINED_BASE_QIDS.map((q) => `wd:${q}`).join(" ");

  const sparqlQuery = `
    SELECT ?baseClass ?baseClassLabel ?directClass ?directClassLabel WHERE {
      VALUES ?targetItem { wd:${qid} }

      ?targetItem wdt:P31 ?directClass.
      ?targetItem wdt:P31/wdt:P279* ?baseClass.

      VALUES ?baseClassInList { ${valuesClause} }
      FILTER (?baseClass = ?baseClassInList)

      SERVICE wikibase:label {
        bd:serviceParam wikibase:language "${lang},en".
        ?baseClass rdfs:label ?baseClassLabel.
        ?directClass rdfs:label ?directClassLabel.
      }
    }
    LIMIT 1
    `;

  try {
    const data = (await sparqlGet(sparqlQuery)) as {
      results?: { bindings?: Array<Record<string, { value: string }>> };
    };
    const results = data.results?.bindings ?? [];

    if (results.length > 0) {
      const baseClassInfo = results[0]!;
      const baseClassQid = baseClassInfo.baseClass!.value.split("/").pop() ?? "";
      let baseClassLabel = baseClassInfo.baseClassLabel!.value;

      if (defaultLabel !== null && baseClassLabel === "") {
        baseClassLabel = defaultLabel;
      }

      wikidataCache[qid]![lang]!.base_type = {
        qid: baseClassQid,
        label: baseClassLabel,
      };
      return wikidataCache[qid]![lang]!.base_type;
    }
    return null; // No base class found from the predefined list
  } catch (e) {
    if (e instanceof SyntaxError) {
      printErr(`Error decoding JSON response from Wikidata for QID ${qid}: ${String(e)}`);
    } else {
      printErr(`Error making request to Wikidata for QID ${qid}: ${String(e)}`);
    }
    return null;
  }
}

// Callable index enrichment functions (mirror of indexer/wikidata.py)

export async function typeFn(
  node: EnrichmentNode,
  attribute: string | null = "data-wikidata-entity",
  lang = "en",
): Promise<string> {
  let qid: string;
  if (attribute === null) {
    qid = node.text;
  } else {
    const v = node.getAttr(attribute);
    qid = Array.isArray(v) ? v.join(" ") : (v ?? "");
  }
  const base = await getBaseType(qid, lang);
  if (base !== null) {
    return base.label;
  }
  log.info(`Couldn't find base type of ${qid}`);
  return "";
}

export async function variants(
  node: EnrichmentNode,
  attribute: string | null = "data-wikidata-entity",
  lang = "en",
): Promise<string> {
  let qid: string;
  if (attribute === null) {
    qid = node.text;
  } else {
    const v = node.getAttr(attribute);
    qid = Array.isArray(v) ? v.join(" ") : (v ?? "");
  }
  return getLabels(qid, lang);
}
