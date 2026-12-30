import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * Minimal logger mirroring the Python `logging` setup:
 * level from LOG_LEVEL env (default INFO). Python's default format is
 * not reproduced; tests only assert on messages via the Python side.
 */
export type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR";

const LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
};

function parseLevel(raw: string | undefined): LogLevel {
  if (!raw) return "INFO";
  const up = raw.toUpperCase();
  if (up === "DEBUG") return "DEBUG";
  if (up === "WARNING" || up === "WARN") return "WARNING";
  if (up === "ERROR") return "ERROR";
  return "INFO";
}

let currentLevel: LogLevel = parseLevel(process.env.LOG_LEVEL);

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

function emit(level: LogLevel, message: string): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[currentLevel]) return;
  const stream = level === "ERROR" ? process.stderr : process.stdout;
  stream.write(`${message}\n`);
}

export const log = {
  debug(message: string): void {
    emit("DEBUG", message);
  },
  info(message: string): void {
    emit("INFO", message);
  },
  warning(message: string): void {
    emit("WARNING", message);
  },
  error(message: string): void {
    emit("ERROR", message);
  },
};

/** Python: print(...) to stderr in load_config / wikidata error paths. */
export function printErr(message: string): void {
  process.stderr.write(`${message}\n`);
}

/**
 * Locate the pagefind binary for the service protocol.
 *
 * Mirrors pagefind.service.get_executable():
 *   1. PAGEFIND_BINARY_PATH env var (if set, used as-is)
 *   2. PATH lookup for "pagefind_extended", then "pagefind"
 * (The Python package additionally tries its bundled pagefind_bin_extended
 * / pagefind_bin pip packages first; those do not exist in the Node world,
 * so PATH is the fallback.)
 *
 * @throws mirrors Python FileNotFoundError from _must_get_executable().
 */
export function getExecutable(): string {
  const envPath = process.env.PAGEFIND_BINARY_PATH;
  if (envPath !== undefined) {
    return envPath;
  }
  const found = which("pagefind_extended") ?? which("pagefind");
  if (found === null) {
    throw new Error("Could not find pagefind binary");
  }
  return found;
}

function which(name: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
      : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
