import { load } from "js-yaml";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { log, printErr } from "./log.js";
import type { LoadedConfig, PagefindIndexConfig } from "./types.js";

/**
 * Mirror of Python load_config() (indexer/pagefind_indexer.py:338-355).
 * Returns undefined (Python: None) on any error, printing the same messages.
 */
export function loadConfig(configFile: string): LoadedConfig {
  const ext = extname(configFile);
  try {
    const text = readFileSync(configFile, "utf-8");
    if (ext.toLowerCase() === ".json" || ext.toLowerCase() === ".jsonc") {
      // Python json.load does not accept comments/trailing commas; JSON.parse matches that.
      return JSON.parse(text) as LoadedConfig;
    }
    if (ext.toLowerCase() === ".yaml" || ext.toLowerCase() === ".yml") {
      return load(text) as LoadedConfig;
    }
    printErr(`Error: Configuration file '${configFile}' must be JSON or YAML.`);
    return undefined;
  } catch (e) {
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
