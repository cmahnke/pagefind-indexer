import { load, loadAll } from "js-yaml";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { log, printErr } from "./log.js";
import type { IndexerConfig, LoadedConfig, PagefindIndexConfig } from "./types.js";

/** Mirror of Python ConfigError (multi-index structure/name errors). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Mirror of Python _flatten_config_docs(): flatten documents into an
 * ordered list of per-index configs. Each doc is a single index config
 * or a mapping with an `indexes:` list. Throws ConfigError on mixing.
 */
export function flattenConfigDocs(docs: unknown[]): IndexerConfig[] {
  const entries: IndexerConfig[] = [];
  for (const doc of docs) {
    if (doc === null || doc === undefined) continue; // empty YAML document
    if (typeof doc !== "object" || Array.isArray(doc)) {
      throw new ConfigError(
        `configuration document must be a mapping, got ${Array.isArray(doc) ? "list" : typeof doc}`,
      );
    }
    const m = doc as Record<string, unknown>;
    if ("indexes" in m) {
      if ("files" in m) {
        throw new ConfigError(
          "configuration document mixes 'indexes:' with top-level 'files:'; use one or the other (no inheritance)",
        );
      }
      const raw = m.indexes;
      if (!Array.isArray(raw) || raw.length === 0) {
        throw new ConfigError("'indexes:' must be a non-empty list of index configurations");
      }
      for (const entry of raw) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw new ConfigError("'indexes:' entries must be mappings");
        }
        entries.push(entry as IndexerConfig);
      }
    } else {
      entries.push(m as IndexerConfig);
    }
  }
  if (entries.length === 0) {
    throw new ConfigError("configuration file contains no index configurations");
  }
  return entries;
}

export interface NamedIndex {
  name: string;
  config: IndexerConfig;
}

/**
 * Mirror of Python normalize_indexes(): assign default names
 * (`index-<n>`, 1-based) and validate uniqueness. Throws ConfigError.
 */
export function normalizeIndexes(rawEntries: IndexerConfig[]): NamedIndex[] {
  const named: NamedIndex[] = [];
  const seen = new Set<string>();
  rawEntries.forEach((entry, idx) => {
    const i = idx + 1;
    let name: string;
    const rawName = (entry as Record<string, unknown>).name;
    if (rawName !== undefined && rawName !== null) {
      if (typeof rawName !== "string" || rawName.trim() === "") {
        throw new ConfigError(`index #${i}: 'name:' must be a non-empty string`);
      }
      name = rawName.trim();
    } else {
      name = `index-${i}`;
    }
    if (seen.has(name)) {
      throw new ConfigError(`duplicate index name '${name}'; index names must be unique`);
    }
    seen.add(name);
    named.push({ name, config: entry });
  });
  return named;
}

/**
 * Mirror of Python load_all_configs(). Returns undefined (Python: None)
 * on file/parse errors. Throws ConfigError on structural problems.
 */
export function loadAllConfigs(configFile: string): IndexerConfig[] | undefined {
  const ext = extname(configFile);
  try {
    const text = readFileSync(configFile, "utf-8");
    let docs: unknown[];
    if (ext.toLowerCase() === ".json" || ext.toLowerCase() === ".jsonc") {
      docs = [JSON.parse(text) as LoadedConfig];
    } else if (ext.toLowerCase() === ".yaml" || ext.toLowerCase() === ".yml") {
      docs = loadAll(text) as unknown[];
    } else {
      printErr(`Error: Configuration file '${configFile}' must be JSON or YAML.`);
      return undefined;
    }
    return flattenConfigDocs(docs);
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    const err = e as NodeJS.ErrnoException;
    if (err && err.code === "ENOENT") {
      printErr(`Error: Configuration file '${configFile}' not found.`);
      return undefined;
    }
    printErr(`Error parsing configuration file '${configFile}': ${String(e)}`);
    return undefined;
  }
}

/**
 * Mirror of Python load_config(): first index config, or undefined.
 * Backward-compatible wrapper around loadAllConfigs().
 */
export function loadConfig(configFile: string): LoadedConfig {
  let entries: IndexerConfig[] | undefined;
  try {
    entries = loadAllConfigs(configFile);
  } catch {
    entries = undefined;
  }
  if (!entries || entries.length === 0) return undefined;
  return entries[0];
}

/**
 * Pagefind service config keys accepted in the top-level `pagefind:` section
 * (mirror of PAGEFIND_CONFIG_KEYS in indexer/pagefind_indexer.py).
 * `output_path` is intentionally excluded.
 */
export const PAGEFIND_CONFIG_KEYS = new Set([
  "root_selector",
  "exclude_selectors",
  "force_language",
  "verbose",
  "logfile",
  "keep_index_url",
  "write_playground",
  "include_characters",
  "max_fragments",
]);

/**
 * Mirror of Python normalize_pagefind_config(). Absent section (old
 * configs) yields {} — identical behaviour to before.
 */
export function normalizePagefindConfig(raw: unknown): PagefindIndexConfig {
  if (raw === null || raw === undefined) {
    return {};
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    log.warning(
      `Ignoring 'pagefind' config section of unexpected type ${Array.isArray(raw) ? "list" : typeof raw}, expected a mapping`,
    );
    return {};
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === "output_path") {
      log.warning(
        "Ignoring 'pagefind.output_path': use 'files.output' (or -o) to control the output directory",
      );
      continue;
    }
    if (!PAGEFIND_CONFIG_KEYS.has(key)) {
      log.warning(`Ignoring unknown 'pagefind' config key '${key}'`);
      continue;
    }
    normalized[key] = value;
  }
  return normalized as PagefindIndexConfig;
}
