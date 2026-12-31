import { log, printErr } from "./log.js";
import type { EnrichmentNode } from "./types.js";

/**
 * Mirror of the GND helpers in indexer/gnd.py (registered in the Python
 * preprocessor as `gnd_type`/`gnd_variants`). Node's fetch is async, so
 * these helpers are async; the preprocessor awaits enrichment functions,
 * so observable behaviour (cache contents, returned strings, error
 * handling) matches.
 */

export const GND_ENDPOINT = "https://lobid.org/gnd";
export const GND_HEADERS: Record<string, string> = {
  Accept: "application/json",
  // Same descriptive UA as the Wikidata helpers (parity).
  "User-Agent":
    "PagefindExperimentalEnrich/0.0.1 (https://christianmahnke.de/) requests-python",
};

interface GndBaseType {
  gid: string;
  label: string;
}

type CacheEntry = {
  labels?: string;
  base_type?: GndBaseType;
  record?: Record<string, unknown>;
};

export const gndCache: Record<string, CacheEntry> = {};

let sessionPerSecond = 1;
let lastRequestAt = 0;
let requestQueue: Promise<unknown> = Promise.resolve();

/** Mirror of gnd.set_rate_limit(). */
export function setGndRateLimit(perSecond: number): void {
  sessionPerSecond = perSecond;
}

export function getGndRateLimit(): number {
  return sessionPerSecond;
}

/** Test hook: clear the module-level cache (Python tests do the same). */
export function clearGndCache(): void {
  for (const k of Object.keys(gndCache)) delete gndCache[k];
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

/** Accept bare ids, 'GND <id>'/'gnd:<id>', and d-nb.info/lobid URLs. */
export function normalizeGndId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let s = value.trim();
  s = s.replace(/^gnd[\s:]*/i, "");
  if (s.includes("/")) s = s.replace(/\/+$/, "").split("/").pop() ?? "";
  if (s.toLowerCase().endsWith(".json")) s = s.slice(0, -".json".length);
  return /^[0-9][0-9Xx-]*$/.test(s) ? s : null;
}

async function fetchRecord(gid: string): Promise<Record<string, unknown> | null> {
  if (gid in gndCache && gndCache[gid]!.record !== undefined) {
    return gndCache[gid]!.record;
  }
  try {
    log.debug(`Querying GND for ${gid}`);
    const data: unknown = await rateLimited(async () => {
      const response = await fetch(`${GND_ENDPOINT}/${gid}.json`, { headers: GND_HEADERS });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.json();
    });
    const record = data as Record<string, unknown>;
    if (gndCache[gid]) gndCache[gid].record = record;
    else gndCache[gid] = { record };
    return record;
  } catch (e) {
    // Callers (getLabels/getBaseType) print their own context-specific
    // message; rethrow so they can mirror the Python error handling.
    throw e;
  }
}

export async function getGndLabels(gid: string, lang = "de"): Promise<string> {
  void lang; // GND labels are not language-negotiated; accepted for symmetry.
  if (gndCache[gid]?.labels !== undefined) return gndCache[gid].labels;
  try {
    const data = await fetchRecord(gid);
    if (data === null) return "";
    const labels: string[] = [];
    for (const variant of (data["variantName"] as unknown[]) ?? []) {
      if (typeof variant === "string" && variant) labels.push(variant);
      else if (variant !== null && typeof variant === "object") {
        const label = (variant as Record<string, unknown>)["label"];
        if (typeof label === "string" && label) labels.push(label);
      }
    }
    const joined = labels.join(";");
    (gndCache[gid] ??= {}).labels = joined;
    return joined;
  } catch (e) {
    if (e instanceof SyntaxError) {
      printErr("Error decoding JSON response from GND.");
    } else {
      printErr(`Error querying GND: ${String(e)}`);
    }
    return "";
  }
}

const BASE_TYPE_TABLE: Array<[string[], string]> = [
  [["Person", "DifferentiatedPerson", "UndifferentiatedPerson"], "Person"],
  [["PlaceOrGeographicName", "GeographicName"], "Place"],
  [["CorporateBody", "Company", "Institution", "OrganOfCorporateBody"], "Organization"],
  [["CreativeWork", "Work", "TextWork", "Map", "Image"], "Work"],
  [["Event", "HistoricalEvent"], "Event"],
  [["BuildingOrMemorial", "Building"], "Building"],
];

export async function getGndBaseType(
  gid: string,
  lang = "de",
  defaultLabel: string | null = null,
): Promise<GndBaseType | null> {
  void lang; // see getGndLabels
  if (gndCache[gid]?.base_type !== undefined) return gndCache[gid].base_type;
  try {
    const data = await fetchRecord(gid);
    if (data === null) return null;
    const types = new Set(
      ((data["type"] as unknown[]) ?? []).map((t) =>
        String(t).split("#").pop()?.split("/").pop() ?? "",
      ),
    );
    for (const [typeSet, label] of BASE_TYPE_TABLE) {
      if (typeSet.some((t) => types.has(t))) {
        const base = { gid, label };
        (gndCache[gid] ??= {}).base_type = base;
        return base;
      }
    }
    if (defaultLabel !== null) {
      const base = { gid, label: defaultLabel };
      (gndCache[gid] ??= {}).base_type = base;
      return base;
    }
    return null; // No mapped base type for this record
  } catch (e) {
    if (e instanceof SyntaxError) {
      printErr(`Error decoding JSON response from GND for GND ID ${gid}: ${String(e)}`);
    } else {
      printErr(`Error making request to GND for GND ID ${gid}: ${String(e)}`);
    }
    return null;
  }
}

// Callable index enrichment functions (mirror of indexer/gnd.py)

export async function gndType(
  node: EnrichmentNode,
  attribute: string | null = "data-gnd-entity",
  lang = "de",
): Promise<string> {
  let raw: string;
  if (attribute === null) {
    raw = node.text;
  } else {
    const v = node.getAttr(attribute);
    raw = Array.isArray(v) ? v.join(" ") : (v ?? "");
  }
  const gid = normalizeGndId(raw);
  if (gid === null) {
    log.info(`Couldn't find base type of ${raw}`);
    return "";
  }
  const base = await getGndBaseType(gid, lang);
  if (base !== null) {
    return base.label;
  }
  log.info(`Couldn't find base type of ${gid}`);
  return "";
}

export async function gndVariants(
  node: EnrichmentNode,
  attribute: string | null = "data-gnd-entity",
  lang = "de",
): Promise<string> {
  let raw: string;
  if (attribute === null) {
    raw = node.text;
  } else {
    const v = node.getAttr(attribute);
    raw = Array.isArray(v) ? v.join(" ") : (v ?? "");
  }
  const gid = normalizeGndId(raw);
  if (gid === null) return "";
  return getGndLabels(gid, lang);
}
