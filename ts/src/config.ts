import { createJiti } from "jiti";
import { loadAll } from "js-yaml";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { log, printErr } from "./log.js";
import type { IndexerConfig, LoadedConfig, PagefindIndexConfig } from "./types.js";

/**
 * JavaScript/TypeScript config extensions (TypeScript implementation
 * only — the Python implementation rejects these; see AGENTS.md
 * "Allowed divergences"). Loaded via jiti, which transpiles TypeScript
 * and handles ESM/CJS interop.
 */
export const JS_TS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

/** True when `configFile` names a JS/TS module config. */
export function isJsTsConfig(configFile: string): boolean {
  return JS_TS_EXTENSIONS.has(extname(configFile).toLowerCase());
}

/** Context passed to a JS/TS config factory default export. */
export interface JsConfigContext {
  /** Absolute path of the config module being loaded. */
  configPath: string;
}

/** A JS/TS config default export given as a factory function. */
export type JsConfigFactory = (ctx: JsConfigContext) => unknown;

/** Type guard for promise/thenable values (async config factories). */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  const maybeThenable = value as { then?: unknown };
  return typeof maybeThenable.then === "function";
}

/**
 * Resolve a JS/TS config module's default-export value to the value
 * that flattenConfigDocs() should consume: await thenables, and call
 * factory functions (sync or async) with the config context, repeating
 * until a plain value (object/array) remains.
 */
async function resolveJsConfigValue(value: unknown, configFile: string): Promise<unknown> {
  let current: unknown = value;
  for (;;) {
    if (typeof current === "function") {
      const factory: JsConfigFactory = current as JsConfigFactory;
      current = factory({ configPath: resolve(configFile) });
      continue;
    }
    if (isPromiseLike(current)) {
      current = await current;
      continue;
    }
    return current;
  }
}

/** Shared jiti instance (module cache is per-process, like require()). */
const jiti = createJiti(import.meta.url);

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
      entries.push(m);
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
 *
 * Synchronous YAML/JSON only: JS/TS module configs need the async
 * loader (loadAllConfigsAsync) because importing a module can involve
 * top-level await / async factories. The CLI uses the async loader for
 * every format, so end users never hit this restriction.
 */
export function loadAllConfigs(configFile: string): IndexerConfig[] | undefined {
  const ext = extname(configFile);
  if (isJsTsConfig(configFile)) {
    printErr(
      `Error: Configuration file '${configFile}' is a JavaScript/TypeScript config; ` +
        `use 'loadAllConfigsAsync' to load it (the CLI supports it transparently).`,
    );
    return undefined;
  }
  try {
    const text = readFileSync(configFile, "utf-8");
    let docs: unknown[];
    if (ext.toLowerCase() === ".json" || ext.toLowerCase() === ".jsonc") {
      const parsed: unknown = JSON.parse(text);
      docs = [parsed];
    } else if (ext.toLowerCase() === ".yaml" || ext.toLowerCase() === ".yml") {
      docs = loadAll(text);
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
 * Async loader additionally supporting JS/TS module configs
 * (TypeScript implementation only; Python rejects those extensions).
 *
 * A JS/TS module's default export may be a single config object, a
 * list of configs, an `{ indexes: [...] }` object, a Promise of any of
 * those, or a (sync/async) factory function returning any of those —
 * normalized through the same flattenConfigDocs() as YAML/JSON, so
 * multi-index structure rules are identical. Relative imports inside
 * the config resolve relative to the config file. Returns undefined
 * on file/parse errors (same messages as the sync loader); throws
 * ConfigError on structural problems.
 *
 * Note: loading a JS/TS config executes arbitrary code — only load
 * configs you trust, exactly like any other code you run locally.
 */
export async function loadAllConfigsAsync(
  configFile: string,
): Promise<IndexerConfig[] | undefined> {
  const ext = extname(configFile).toLowerCase();
  if (ext === ".json" || ext === ".jsonc" || ext === ".yaml" || ext === ".yml") {
    return loadAllConfigs(configFile);
  }
  if (!isJsTsConfig(configFile)) {
    printErr(
      `Error: Configuration file '${configFile}' must be JSON, YAML or a JavaScript/TypeScript module.`,
    );
    return undefined;
  }
  const absPath = resolve(configFile);
  if (!existsSync(absPath)) {
    printErr(`Error: Configuration file '${configFile}' not found.`);
    return undefined;
  }
  try {
    const loaded: unknown = await jiti.import<unknown>(absPath, { default: true });
    const resolved = await resolveJsConfigValue(loaded, configFile);
    const docs: unknown[] = Array.isArray(resolved) ? resolved : [resolved];
    return flattenConfigDocs(docs);
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    printErr(`Error parsing configuration file '${configFile}': ${String(e)}`);
    return undefined;
  }
}

/**
 * Async mirror of loadConfig(): first index config, or undefined.
 * Supports JS/TS module configs (see loadAllConfigsAsync).
 */
export async function loadConfigAsync(configFile: string): Promise<LoadedConfig> {
  let entries: IndexerConfig[] | undefined;
  try {
    entries = await loadAllConfigsAsync(configFile);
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
  return normalized;
}
