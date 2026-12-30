import { load } from "js-yaml";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { printErr } from "./log.js";
import type { LoadedConfig } from "./types.js";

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
