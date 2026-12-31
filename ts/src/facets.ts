import { readFileSync } from "node:fs";
import { load as loadYaml } from "js-yaml";
import type { EnrichmentNode } from "./types.js";
import type { ParsedDocument, SegNode } from "./segmenter.js";
import { textContent } from "./segmenter.js";

/**
 * Mirror of indexer/facets.py: facet extraction (entity markup + German
 * regex dates) over canonical segmenter records, plus the `normalize`
 * and `german_date` enrichment functions.
 */

/**
 * Load a facets entities table -> {authorities, aliasMaps}.
 * Table shape: {key: {canonical: {aliases?, authority?, id?, uri?, wikidata?}}}.
 * Mirror of _load_entities_table() in pagefind_indexer.py.
 */
export function loadEntitiesTable(path?: string | null): {
  authorities: Record<string, Record<string, Record<string, unknown>>>;
  aliasMaps: Record<string, Record<string, string>>;
} {
  const authorities: Record<string, Record<string, Record<string, unknown>>> = {};
  const aliasMaps: Record<string, Record<string, string>> = {};
  if (!path) return { authorities, aliasMaps };
  const table = (loadYaml(readFileSync(path, "utf-8")) ?? {}) as Record<string, unknown>;
  for (const [key, entriesRaw] of Object.entries(table)) {
    const entries = (entriesRaw ?? {}) as Record<string, Record<string, unknown>>;
    const amap: Record<string, string> = {};
    for (const [canonical, entry] of Object.entries(entries)) {
      (authorities[key] ??= {})[canonical] = entry;
      const aliases = (entry["aliases"] as string[] | undefined) ?? [canonical];
      for (const alias of aliases) amap[alias] = canonical;
    }
    aliasMaps[key] = amap;
  }
  return { authorities, aliasMaps };
}

/** Canonicalize one facet value through an alias map (identity if absent). */
export function foldFacetValue(
  aliasMaps: Record<string, Record<string, string>> | undefined,
  field: string,
  value: string,
): string {
  return aliasMaps?.[field]?.[value] ?? value;
}

export const FACET_KEYS = ["person", "place", "org", "date", "year"] as const;

export interface ExtractionConfig {
  facetKeys: string[];
  deriveYearFrom: string;
  months: Record<string, number>;
  datePatterns: string[];
  twoDigitYearPivot: number;
  normalize: { stripTrailing: string; stripParentheticalSuffix: boolean };
  surnameFallback: { keys: string[]; minLength: number };
  archiveExclude: string[];
}

export const DEFAULT_EXTRACTION: ExtractionConfig = {
  facetKeys: ["person", "place", "org", "date", "year"],
  deriveYearFrom: "date",
  months: {
    januar: 1, februar: 2, märz: 3, april: 4, mai: 5, juni: 6,
    juli: 7, august: 8, september: 9, oktober: 10, november: 11, dezember: 12,
  },
  datePatterns: [
    "(?P<day>\\d{1,2})\\.\\s*(?P<month>Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\\w*\\s*(?P<year>\\d{2,4})",
    "(?P<day>\\d{1,2})\\.(?P<month>\\d{1,2})\\.(?P<year>\\d{2,4})",
  ],
  twoDigitYearPivot: 30,
  normalize: { stripTrailing: ".,;:", stripParentheticalSuffix: true },
  surnameFallback: { keys: ["person"], minLength: 4 },
  archiveExclude: ["gesamt"],
};

export function extractionConfig(mapping?: Record<string, unknown> | null): ExtractionConfig {
  const cfg: ExtractionConfig = { ...DEFAULT_EXTRACTION };
  const section = (mapping?.["extraction"] ?? null) as Record<string, unknown> | null;
  if (section) {
    for (const [k, v] of Object.entries(section)) {
      (cfg as unknown as Record<string, unknown>)[k] = v;
    }
  }
  return cfg;
}

export function normalizeValue(text: string, cfg?: ExtractionConfig["normalize"]): string {
  const norm = cfg ?? DEFAULT_EXTRACTION.normalize;
  let out = text.replace(/\s+/g, " ").trim();
  if (norm.stripParentheticalSuffix) out = out.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const trailing = norm.stripTrailing;
  let end = out.length;
  while (end > 0 && trailing.includes(out[end - 1]!)) end -= 1;
  return out.slice(0, end);
}

export function normalizeForMatch(text: string, cfg?: ExtractionConfig["normalize"]): string {
  return normalizeValue(text, cfg).toLowerCase();
}

function isoDate(year: number, month: number, day: number, pivot: number): string | null {
  let y = year;
  if (y < 100) y += y >= pivot ? 1900 : 2000;
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  const p2 = (n: number): string => String(n).padStart(2, "0");
  return `${String(y).padStart(4, "0")}-${p2(month)}-${p2(day)}`;
}

const NAMED_RE_CACHE = new Map<string, RegExp>();

export function regexDates(lineText: string, cfg?: ExtractionConfig): string[] {
  const conf = cfg ?? DEFAULT_EXTRACTION;
  const out: string[] = [];
  for (const pattern of conf.datePatterns) {
    // JS RegExp has no (?P<name>...) syntax; translate to named groups.
    const jsPattern = pattern.replace(/\(\?P<(\w+)>/g, "(?<$1>");
    let re = NAMED_RE_CACHE.get(jsPattern);
    if (!re) {
      re = new RegExp(jsPattern, "giu");
      NAMED_RE_CACHE.set(jsPattern, re);
    }
    re.lastIndex = 0;
    for (const m of lineText.matchAll(re)) {
      const g = m.groups ?? {};
      const monthRaw = g["month"] ?? "";
      let month: number | null = null;
      if (/^\d+$/.test(monthRaw)) month = Number(monthRaw);
      else month = conf.months[monthRaw.toLowerCase()] ?? null;
      if (month === null) continue;
      const iso = isoDate(Number(g["year"]), month, Number(g["day"]), conf.twoDigitYearPivot);
      if (iso && !out.includes(iso)) out.push(iso);
    }
  }
  return out;
}

function descendantsOf(el: SegNode): SegNode[] {
  const out: SegNode[] = [];
  const walk = (n: SegNode): void => {
    for (const c of n.children) { out.push(c); walk(c); }
  };
  walk(el);
  return out;
}

interface EntityRelation {
  key: string;
  rawText: string;
  when: string | null;
  facs: string[];
}

export function entityElements(root: SegNode, entitiesSpec: Record<string, unknown>): EntityRelation[] {
  const out: EntityRelation[] = [];
  for (const el of [root, ...descendantsOf(root)]) {
    const spec = entitiesSpec[el.tag];
    if (!spec) continue;
    let key: string;
    let when: string | null = null;
    if (typeof spec === "object" && spec !== null) {
      const s = spec as Record<string, unknown>;
      key = typeof s["key"] === "string" ? s["key"] : "";
      if (typeof s["whenAttr"] === "string" && s["whenAttr"]) when = el.attrs[s["whenAttr"]] ?? null;
    } else if (typeof spec === "string") {
      key = spec;
    } else {
      continue;
    }
    const facs: string[] = [];
    for (const desc of descendantsOf(el)) {
      const f = desc.attrs["facs"];
      if (f) facs.push(f.replace(/^#/, ""));
    }
    out.push({ key, rawText: textContent(el), when, facs });
  }
  return out;
}

function dateFacetValues(rawText: string, when: string | null, cfg: ExtractionConfig): string[] {
  const values: string[] = [];
  if (when && /^\d{4}(-\d{2}){0,2}$/.test(when.trim())) values.push(when.trim());
  for (const iso of regexDates(rawText, cfg)) {
    if (!values.includes(iso)) values.push(iso);
  }
  return values;
}

export interface FacetStats {
  markup: number;
  text_match: number;
  date_match: number;
  regex_date: number;
  unmatched: number;
}

export function extractFacets(
  parsedByStem: Record<string, ParsedDocument>,
  docRoots: Record<string, SegNode>,
  mapping?: Record<string, unknown> | null,
): { facets: Record<string, Array<Record<string, Set<string>>>>; stats: FacetStats } {
  const cfg = extractionConfig(mapping ?? undefined);
  const entitiesSpec = ((mapping?.["entities"] ?? {}) as Record<string, unknown>);
  const facetKeys = cfg.facetKeys.length ? cfg.facetKeys : [...FACET_KEYS];

  const facets: Record<string, Array<Record<string, Set<string>>>> = {};
  const wordLine = new Map<string, [string, number]>();
  const lineDates: Record<string, string[][]> = {};
  for (const [stem, parsed] of Object.entries(parsedByStem)) {
    facets[stem] = parsed.lines.map(() => {
      const o: Record<string, Set<string>> = {};
      for (const k of facetKeys) o[k] = new Set();
      return o;
    });
    lineDates[stem] = [];
    parsed.lines.forEach((line, idx) => {
      for (const w of line.words) {
        if (w.id) wordLine.set(w.id, [stem, idx]);
      }
      lineDates[stem]!.push(regexDates(line.text, cfg));
    });
  }

  const stats: FacetStats = { markup: 0, text_match: 0, date_match: 0, regex_date: 0, unmatched: 0 };
  const deriveFrom = cfg.deriveYearFrom || "date";

  const add = (stem: string, lineIdx: number, key: string, value: string): void => {
    const lineFacets = facets[stem]![lineIdx]!;
    (lineFacets[key] ??= new Set()).add(value);
    if (key === deriveFrom) (lineFacets["year"] ??= new Set()).add(value.slice(0, 4));
  };

  const applyEntity = (stemHint: string, relations: EntityRelation[]): void => {
    for (const { key, rawText, when, facs } of relations) {
      const targets: Array<[string, number]> = [];
      for (const f of facs) {
        const t = wordLine.get(f);
        if (t && t[0] === stemHint) targets.push(t);
      }
      if (targets.length) {
        for (const [s, idx] of targets) {
          if (key === "date") {
            for (const v of dateFacetValues(rawText, when, cfg)) add(s, idx, "date", v);
          } else {
            add(s, idx, key, normalizeValue(rawText, cfg.normalize));
          }
        }
        stats.markup += 1;
        continue;
      }
      stats.unmatched += 1;
    }
  };

  for (const [stem, root] of Object.entries(docRoots)) {
    if (root) applyEntity(stem, entityElements(root, entitiesSpec));
  }

  for (const [stem, parsed] of Object.entries(parsedByStem)) {
    parsed.lines.forEach((line, idx) => {
      if (facets[stem]![idx]!["date"]?.size) return;
      for (const iso of lineDates[stem]![idx]!) {
        add(stem, idx, "date", iso);
        stats.regex_date += 1;
      }
      void line;
    });
  }
  return { facets, stats };
}

// Callable index enrichment functions (mirror of indexer/facets.py)

export function normalize(
  node: EnrichmentNode,
  attribute: string | null = null,
): string {
  let text: string;
  if (attribute === null) {
    text = node.text;
  } else if (node.hasAttr(attribute)) {
    const v = node.getAttr(attribute);
    text = Array.isArray(v) ? v.join(" ") : (v ?? "");
  } else {
    return "";
  }
  return normalizeValue(text);
}

export function germanDate(
  node: EnrichmentNode,
  attribute: string | null = null,
  mode = "iso",
): string {
  let text: string;
  if (attribute === null) {
    text = node.text;
  } else if (node.hasAttr(attribute)) {
    const v = node.getAttr(attribute);
    text = Array.isArray(v) ? v.join(" ") : (v ?? "");
  } else {
    return "";
  }
  const dates = regexDates(text);
  if (!dates.length) return "";
  return mode === "year" ? dates[0]!.slice(0, 4) : dates[0]!;
}
