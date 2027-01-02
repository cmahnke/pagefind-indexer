import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { load as loadYaml } from "js-yaml";
import { log, setLogLevel } from "./log.js";
import {
  ConfigError,
  loadAllConfigsAsync,
  normalizeIndexes,
  normalizePagefindConfig,
  type NamedIndex,
} from "./config.js";
import { createFileList } from "./files.js";
import { getRedirectUrl, preprocessHtmlFile } from "./preprocessor.js";
import { PagefindIndex } from "./service.js";
import { setRateLimit } from "./wikidata.js";
import { setGndRateLimit } from "./gnd.js";
import { segmentSources, type NormalizedSource } from "./segmenter.js";
import { extractFacets, loadEntitiesTable } from "./facets.js";
import type {
  EnrichmentFunction,
  IndexerConfig,
  PagefindIndexConfig,
  TransformPageFunction,
} from "./types.js";

export const DEFAULT_INCLUDE = ["**/*.htm", "**/*.html"];

export interface Page {
  relativePath: string;
  filepath: string;
  contents: string[];
}

export function first(page: Page): string {
  return page.contents[0]!;
}

export interface FacetsConfig {
  sidecar: boolean;
  entities?: string | undefined;
}

export function collectFacetCounts(contents: string[]): Record<string, Map<string, number>> {
  const counts: Record<string, Map<string, number>> = {};
  const bump = (key: string, value: string): void => {
    const m = (counts[key] ??= new Map());
    m.set(value, (m.get(value) ?? 0) + 1);
  };
  for (const content of contents) {
    const $ = cheerio.load(content, { xml: false });
    $("*").each((_, el) => {
      const attribs = (el as unknown as { attribs?: Record<string, string> }).attribs ?? {};
      for (const [attr, val] of Object.entries(attribs)) {
        if (attr.startsWith("data-pagefind-filter-")) {
          bump(attr.slice("data-pagefind-filter-".length), val);
        } else if (attr === "data-pagefind-filter") {
          const spec = val.trim();
          const colon = spec.indexOf(":");
          if (colon > 0 && !spec.slice(0, colon).includes("[")) {
            bump(spec.slice(0, colon).trim(), spec.slice(colon + 1).trim());
          } else if (/^[A-Za-z0-9_-]+$/.test(spec)) {
            const text = $(el).text().trim();
            if (text) bump(spec, text);
          }
        }
      }
    });
  }
  return counts;
}

export function writeFacetsSidecar(
  contents: string[],
  outputDir: string,
  facetsConfig: FacetsConfig,
): void {
  const counts = collectFacetCounts(contents);
  const authorities: Record<string, Record<string, Record<string, unknown>>> = {};
  if (facetsConfig.entities) {
    const table = (loadYaml(readFileSync(facetsConfig.entities, "utf-8")) ?? {}) as Record<string, unknown>;
    for (const [key, entriesRaw] of Object.entries(table)) {
      const entries = (entriesRaw ?? {}) as Record<string, Record<string, unknown>>;
      const aliasToCanonical = new Map<string, string>();
      for (const [canonical, entry] of Object.entries(entries)) {
        (authorities[key] ??= {})[canonical] = entry;
        const aliases = (entry["aliases"] as string[] | undefined) ?? [canonical];
        for (const alias of aliases) aliasToCanonical.set(alias, canonical);
      }
      if (counts[key]) {
        const folded = new Map<string, number>();
        for (const [value, count] of counts[key]) {
          const canon = aliasToCanonical.get(value) ?? value;
          folded.set(canon, (folded.get(canon) ?? 0) + count);
        }
        counts[key] = folded;
      }
    }
  }
  const data: Record<string, unknown[]> = {};
  for (const key of Object.keys(counts).sort()) {
    const entries = [...counts[key]!.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([value, count]) => {
        const entry: Record<string, unknown> = { value, count };
        const auth = authorities[key]?.[value] ?? {};
        if (typeof auth["uri"] === "string" && auth["uri"]) {
          entry["authority"] = typeof auth["authority"] === "string" ? auth["authority"] : "";
          entry["id"] = typeof auth["id"] === "string" ? auth["id"] : "";
          entry["uri"] = auth["uri"];
        }
        if (typeof auth["wikidata"] === "string" && auth["wikidata"]) {
          entry["wikidata"] = auth["wikidata"];
        }
        return entry;
      });
    data[key] = entries;
  }
  mkdirSync(outputDir, { recursive: true });
  const out = join(outputDir, "facets.json");
  writeFileSync(out, `${JSON.stringify(data, null, 1)}\n`);
  log.info(`Facets sidecar written to '${out}'`);
}

export async function indexPages(
  pages: Page[],
  outputDir: string,
  urlHandling = "default",
  pagefindConfig: PagefindIndexConfig | null = null,
  facetsConfig: FacetsConfig | null = null,
): Promise<void> {
  // keep_index_url=true keeps the /index.html suffix in result URLs; the
  // default (absent/false) preserves the historical stripping below.
  const keepIndexUrl = Boolean(pagefindConfig?.keep_index_url);
  // Internal injection (post-normalization), mirroring Python index():
  // store the resolved output dir as output_path so the exit write
  // (closeWithWrite -> writeFiles() no-arg fallback) targets the same
  // directory instead of the binary default ./pagefind. service.ts
  // already strips output_path from the NewIndex wire config. User-facing
  // `pagefind.output_path` remains rejected by normalizePagefindConfig.
  const serviceConfig: PagefindIndexConfig = { ...(pagefindConfig ?? {}), output_path: outputDir };
  const idx = await PagefindIndex.open(serviceConfig);
  let failed = false;
  try {
    let processed = 0;
    for (const page of pages) {
      const relativePath = page.relativePath;
      const filepath = page.filepath;
      const content = first(page);

      let url = `/${relativePath}`;
      if (urlHandling === "redirect") {
        const redirectUrl = getRedirectUrl(content);
        if (redirectUrl) {
          log.debug(`Using meta refresh URL '${redirectUrl}' for ${relativePath}`);
          url = redirectUrl;
        } else {
          log.debug(`No meta refresh URL found for ${relativePath}, using default '${url}'`);
        }
      }
      // Use the canonical form of internal URLs, GitHub Pages (and most
      // servers) serve 'index.html' files without the file name. Skipped
      // when pagefind.keep_index_url is true.
      if (!keepIndexUrl && url.endsWith("/index.html")) {
        url = url.slice(0, url.length - "index.html".length);
      }

      try {
        await idx.addHtmlFile({ url, content, sourcePath: filepath });
        processed += 1;
      } catch (e) {
        log.error(`Error processing file ${filepath}: ${String(e)}`);
      }
    }
    log.info(`Processed ${processed} HTML files.`);
    log.info(`Writing Pagefind index to '${outputDir}'...`);
    await idx.writeFiles(outputDir);
    log.info("Pagefind indexing complete!");
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    if (failed) {
      await idx.closeWithoutWrite().catch(() => undefined);
    } else {
      // Mirror Python __aexit__: writes again to the default output path.
      await idx.closeWithWrite().catch(() => undefined);
    }
  }
  if (!failed && facetsConfig?.sidecar) {
    writeFacetsSidecar(pages.map(first), outputDir, facetsConfig);
  }
}

export interface ResolvedIndex {
  sourceDir: string;
  outputDir: string;
  /** HTML include globs; null for sources-only indexes (no HTML scan). */
  include: string[] | null;
  exclude: string[] | null;
  ignore: string | string[] | null;
  urlHandling: string;
  pagefindConfig: PagefindIndexConfig;
  indexConfig: Record<string, unknown>;
  /** False for sources-only indexes (all HTML sections absent). */
  htmlSource?: boolean | undefined;
  /** JS/TS-config transform hook (TS implementation only), if configured. */
  transformPage?: TransformPageFunction | undefined;
  /** Per-index custom enrichment functions (TS implementation only). */
  functions?: Record<string, EnrichmentFunction> | undefined;
  /** Generic source-segmentation entries (TEI/PAGE/ALTO/hOCR); [] when absent. */
  sources?: NormalizedSource[] | undefined;
  /** Opt-in facets.json sidecar config; null when absent. */
  facetsConfig?: FacetsConfig | null | undefined;
}

/** Mirror of Python _require_mapping(): section must be a non-null,
 *  non-array object. Throws ConfigError with the same message. */
export function requireMapping(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`'${label}:' section must be a mapping`);
  }
  return value as Record<string, unknown>;
}

/** Mirror of Python _path_value(): null/undefined = absent; non-string or
 *  empty/whitespace-only rejected with ConfigError (same message). */
export function pathValue(value: unknown, label: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`'${label}' must be a non-empty string path`);
  }
  return value;
}

/** Mirror of Python normalize_sources(). */
export function normalizeSources(value: unknown): NormalizedSource[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ConfigError("'sources:' must be a list of mappings");
  }
  const out: NormalizedSource[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ConfigError("'sources:' entries must be mappings");
    }
    const e = entry as Record<string, unknown>;
    const dir = pathValue(e["dir"], "sources.dir");
    if (dir === undefined) {
      throw new ConfigError("sources entry requires 'dir'");
    }
    const excludeRaw = e["exclude"] ?? [];
    if (!Array.isArray(excludeRaw) || !excludeRaw.every((x) => typeof x === "string")) {
      throw new ConfigError("'sources.exclude' must be a list of strings");
    }
    out.push({
      dir,
      mapping: pathValue(e["mapping"], "sources.mapping") ?? null,
      records: e["records"] === true,
      exclude: [...excludeRaw],
    });
  }
  return out;
}

/** Mirror of Python normalize_facets_config(). */
export function normalizeFacetsConfig(value: unknown): FacetsConfig | null {
  if (value === null || value === undefined) return null;
  const cfg = requireMapping(value, "facets");
  return {
    sidecar: cfg["sidecar"] === true,
    entities: pathValue(cfg["entities"], "facets.entities"),
  };
}

/**
 * Mirror of Python resolve_index(). Precedence: CLI flag >
 * files.source/files.output > default (<source>/pagefind). applyCli=false
 * ignores CLI values (all but first selected index). Throws ConfigError
 * (or Error("'content'") mirror) on missing required sections.
 *
 * Sources-only indexes (no files:/content:/index: sections at all)
 * resolve from their sources: entries alone: sourceDir is the first
 * entry's dir (log/playground-warning anchor only) and the output
 * directory is required explicitly (-o). The relaxation is
 * all-or-nothing: any HTML section present keeps the historical path.
 */
export function resolveIndex(
  config: IndexerConfig,
  cliSource?: string,
  cliOutput?: string,
  applyCli = true,
): ResolvedIndex {
  if (!config || !("files" in config) || config.files === undefined) {
    const cfgRec = (config ?? {}) as Record<string, unknown>;
    if (config && !("content" in cfgRec) && !("index" in cfgRec)) {
      const sources = normalizeSources(cfgRec["sources"]);
      if (!sources.length) {
        throw new ConfigError(
          "No file section in config! (a sources-only index requires a non-empty 'sources:' section)",
        );
      }
      let outputDir: string;
      if (applyCli && cliOutput !== undefined) {
        outputDir = pathValue(cliOutput, "output (-o/--output)")!;
      } else {
        throw new ConfigError(
          "sources-only index requires an explicit output directory " +
          "(set -o/--output; there is no files.source to default from)",
        );
      }
      let urlHandling = (config.url_handling) ?? "default";
      if (urlHandling !== "default" && urlHandling !== "redirect") {
        log.warning(`Unknown url_handling option '${urlHandling}', falling back to 'default'`);
        urlHandling = "default";
      }
      // JS/TS-only hooks: validate even without an index: section.
      const rawTransform = cfgRec["transformPage"];
      let transformPage: TransformPageFunction | undefined;
      if (rawTransform !== undefined && rawTransform !== null) {
        if (typeof rawTransform !== "function") {
          throw new ConfigError(
            "'transformPage' must be a function (only supported in JS/TS configs; see docs/config.md)",
          );
        }
        transformPage = rawTransform as TransformPageFunction;
      }
      const rawFunctions = cfgRec["functions"];
      let functions: Record<string, EnrichmentFunction> | undefined;
      if (rawFunctions !== undefined && rawFunctions !== null) {
        const functionsMapping = requireMapping(rawFunctions, "functions");
        const validated: Record<string, EnrichmentFunction> = {};
        for (const [fnName, fnValue] of Object.entries(functionsMapping)) {
          if (typeof fnValue !== "function") {
            throw new ConfigError(
              `'functions.${fnName}' must be a function (only supported in JS/TS configs; see docs/config.md)`,
            );
          }
          validated[fnName] = fnValue as EnrichmentFunction;
        }
        functions = validated;
      }
      return {
        sourceDir: sources[0]!.dir,
        outputDir,
        include: null,
        exclude: null,
        ignore: null,
        urlHandling,
        pagefindConfig: normalizePagefindConfig(cfgRec["pagefind"]),
        indexConfig: {},
        ...(transformPage !== undefined ? { transformPage } : {}),
        ...(functions !== undefined ? { functions } : {}),
        sources,
        facetsConfig: normalizeFacetsConfig(cfgRec["facets"]),
        htmlSource: false,
      };
    }
    throw new ConfigError("No file section in config!");
  }
  const filesCfg = requireMapping(config.files, "files") as IndexerConfig["files"] & Record<string, unknown>;

  let sourceDir: string | undefined;
  if (applyCli && cliSource !== undefined) {
    sourceDir = pathValue(cliSource, "source (-s/--source)");
  } else {
    sourceDir = pathValue(filesCfg.source, "files.source");
  }
  if (sourceDir === undefined) {
    throw new ConfigError("No source directory configured (set files.source or -s/--source)");
  }

  let outputDir: string | undefined;
  if (applyCli && cliOutput !== undefined) {
    outputDir = pathValue(cliOutput, "output (-o/--output)");
  } else {
    outputDir = pathValue(filesCfg.output, "files.output");
  }
  if (outputDir === undefined) {
    outputDir = join(sourceDir, "pagefind");
  }

  const include = (filesCfg.include) ?? [...DEFAULT_INCLUDE];
  const exclude = (filesCfg.exclude) ?? null;

  const contentSection = (config as Record<string, unknown>).content;
  if (contentSection === undefined) {
    // Mirror Python KeyError("content") — see resolve_index() note.
    throw new Error("'content'");
  }
  const contentCfg = requireMapping(contentSection, "content");
  const ignore = ("ignore" in contentCfg ? (contentCfg.ignore as string | string[]) : null);

  let urlHandling = (config.url_handling) ?? "default";
  if (urlHandling !== "default" && urlHandling !== "redirect") {
    log.warning(`Unknown url_handling option '${urlHandling}', falling back to 'default'`);
    urlHandling = "default";
  }

  if (!("index" in config) || config.index === undefined) {
    throw new ConfigError("No index section in config!");
  }
  const indexConfig = requireMapping(config.index, "index");

  // JS/TS-config transform hook (TypeScript implementation only).
  // YAML/JSON configs cannot define functions; a non-function value
  // here is a config authoring error, not something to silently ignore.
  const rawTransform = (config as Record<string, unknown>).transformPage;
  let transformPage: TransformPageFunction | undefined;
  if (rawTransform !== undefined && rawTransform !== null) {
    if (typeof rawTransform !== "function") {
      throw new ConfigError(
        "'transformPage' must be a function (only supported in JS/TS configs; see docs/config.md)",
      );
    }
    transformPage = rawTransform as TransformPageFunction;
  }

  // JS/TS-config custom enrichment functions (TypeScript implementation
  // only): per-index name -> function registry for `index:` selector
  // definitions. Same strictness as transformPage above.
  const rawFunctions = (config as Record<string, unknown>).functions;
  let functions: Record<string, EnrichmentFunction> | undefined;
  if (rawFunctions !== undefined && rawFunctions !== null) {
    const functionsMapping = requireMapping(rawFunctions, "functions");
    const validated: Record<string, EnrichmentFunction> = {};
    for (const [fnName, fnValue] of Object.entries(functionsMapping)) {
      if (typeof fnValue !== "function") {
        throw new ConfigError(
          `'functions.${fnName}' must be a function (only supported in JS/TS configs; see docs/config.md)`,
        );
      }
      validated[fnName] = fnValue as EnrichmentFunction;
    }
    functions = validated;
  }

  return {
    sourceDir,
    outputDir,
    include,
    exclude,
    ignore,
    urlHandling,
    pagefindConfig: normalizePagefindConfig((config as Record<string, unknown>).pagefind),
    indexConfig,
    ...(transformPage !== undefined ? { transformPage } : {}),
    ...(functions !== undefined ? { functions } : {}),
    sources: normalizeSources((config as Record<string, unknown>).sources),
    facetsConfig: normalizeFacetsConfig((config as Record<string, unknown>).facets),
    htmlSource: true,
  };
}

/** Mirror of Python select_indexes(): filter by --index names, config order. */
export function selectIndexes(named: NamedIndex[], requested?: string[]): NamedIndex[] {
  if (!requested || requested.length === 0) return [...named];
  const available = named.map((n) => n.name);
  for (const req of requested) {
    if (!available.includes(req)) {
      throw new ConfigError(`unknown index '${req}'; available indexes: ${available.join(", ")}`);
    }
  }
  const wanted = new Set(requested);
  return named.filter((n) => wanted.has(n.name));
}

export interface CliArgs {
  source?: string | undefined;
  config: string;
  output?: string | undefined;
  /** Repeatable --index NAME values; undefined = all indexes. */
  index?: string[] | undefined;
  limit: number;
  debug: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  let source: string | undefined;
  let config: string | undefined;
  let output: string | undefined;
  let index: string[] | undefined;
  let limit = 1;
  let debug = false;

  const usage = `usage: pagefind-indexer [-s SOURCE] -c CONFIG [-o OUTPUT] [--index NAME] [-l LIMIT] [-d] [-h]

Index page

options:
  -s, --source SOURCE  The source directory containing HTML files to be indexed (default: None)
  -c, --config CONFIG  File containing configuration (JSON, YAML or JS/TS module; JS/TS configs require the TypeScript implementation)
  -o, --output OUTPUT  The directory where Pagefind will write its index files. Defaults to a 'pagefind' subdirectory within the source directory. (default: None)
  --index NAME         Build only the named index (repeatable). With multiple indexes in the config, omitting this builds all of them. -o/-s apply to the first selected index only. (default: None)
  -l, --limit LIMIT    The maximum number of requests per second (default: 1)
  -d, --debug          Enable debug logging (default: False)
  -h, --help           Show help`;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) {
        process.stderr.write(`pagefind-indexer: error: argument requires a value: ${a}\n`);
        process.exit(2);
      }
      return v;
    };
    // --opt=value form
    const eq = a.indexOf("=");
    const flag = eq > 0 && a.startsWith("--") ? a.slice(0, eq) : a;
    const inlineVal = eq > 0 && a.startsWith("--") ? a.slice(eq + 1) : undefined;
    const take = (): string => (inlineVal !== undefined ? inlineVal : next());

    switch (flag) {
      case "-s":
      case "--source":
        source = take();
        break;
      case "-c":
      case "--config":
        config = take();
        break;
      case "-o":
      case "--output":
        output = take();
        break;
      case "--index": {
        const v = take();
        (index ??= []).push(v);
        break;
      }
      case "-l":
      case "--limit": {
        const v = take();
        const n = Number(v);
        if (!Number.isInteger(n)) {
          process.stderr.write(`pagefind-indexer: error: argument -l/--limit: invalid int value: '${v}'\n`);
          process.exit(2);
        }
        limit = n;
        break;
      }
      case "-d":
      case "--debug":
        debug = true;
        break;
      case "-h":
      case "--help":
        process.stdout.write(usage + "\n");
        process.exit(0);
        break;
      default:
        process.stderr.write(`pagefind-indexer: error: unrecognized arguments: ${a}\n`);
        process.exit(2);
    }
  }

  if (!config) {
    process.stderr.write("pagefind-indexer: error: the following arguments are required: -c/--config\n");
    process.exit(2);
  }
  return { source, config: config, output, index, limit, debug };
}

/** Mirror of Python _is_path_inside(): normalized prefix check. */
export function isPathInside(child: string, parent: string): boolean {
  const norm = (p: string): string => {
    const parts = p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
    const out: string[] = [];
    for (const s of parts) {
      if (s === "..") out.pop();
      else out.push(s);
    }
    return out.join("/");
  };
  const c = norm(child);
  const par = norm(parent);
  return c === par || c.startsWith(par + "/");
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);

  if (args.debug) {
    setLogLevel("DEBUG");
  }

  let named: NamedIndex[];
  let selected: NamedIndex[];
  try {
    const rawEntries = await loadAllConfigsAsync(args.config);
    if (rawEntries === undefined) {
      throw new Error("Failed to load config!");
    }
    named = normalizeIndexes(rawEntries);
    selected = selectIndexes(named, args.index);
  } catch (e) {
    if (e instanceof ConfigError && args.index && e.message.includes("unknown index")) {
      process.stderr.write(`pagefind-indexer: error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }

  setRateLimit(args.limit);
  setGndRateLimit(args.limit);

  // Resolve every selected index up front (mirror of Python run()):
  // structural errors abort before any output is written; per-index
  // build failures below still continue with the remaining indexes.
  const resolvedByName: Array<{ name: string; resolved: ResolvedIndex }> = [];
  try {
    for (let pos = 0; pos < selected.length; pos++) {
      const entry = selected[pos]!;
      const isFirst = pos === 0;
      if (!isFirst && (args.output !== undefined || args.source !== undefined)) {
        log.warning(
          `CLI -o/-s apply to the first selected index ('${selected[0]!.name}') only; index '${entry.name}' uses its configured paths`,
        );
      }
      const resolved = resolveIndex(entry.config, args.source, args.output, isFirst);
      resolvedByName.push({ name: entry.name, resolved });
    }
  } catch (e) {
    if (e instanceof ConfigError || (e instanceof Error && e.message === "'content'")) {
      throw new Error(e.message, { cause: e });
    }
    throw e;
  }

  // Duplicate *resolved* output warning.
  const seenOutputs = new Map<string, string>();
  for (const { name, resolved } of resolvedByName) {
    const out = resolved.outputDir;
    const prev = seenOutputs.get(out);
    if (prev !== undefined) {
      log.warning(
        `Indexes '${prev}' and '${name}' share output directory '${out}'; the later build will overwrite the earlier one`,
      );
    } else {
      seenOutputs.set(out, name);
    }
  }

  const built: string[] = [];
  const failed: string[] = [];

  for (const { name, resolved } of resolvedByName) {
    // Warn-only: playground HTML under source may be self-indexed later.
    if (
      resolved.pagefindConfig?.write_playground &&
      isPathInside(resolved.outputDir, resolved.sourceDir)
    ) {
      log.warning(
        `[${name}] Output directory '${resolved.outputDir}' is inside source '${resolved.sourceDir}' with write_playground enabled; playground HTML may be indexed on a later run`,
      );
    }
    try {
      log.info(`[${name}] Starting Pagefind indexing for '${resolved.sourceDir}'...`);
      log.info(`[${name}] Output directory: '${resolved.outputDir}'`);
      log.info(`Using configuration from: '${args.config}'`);
      log.info(`[${name}] URL handling strategy: '${resolved.urlHandling}'`);

      const { aliasMaps } = loadEntitiesTable(resolved.facetsConfig?.entities);
      const pages: Page[] = [];
      if (resolved.htmlSource ?? true) {
        const fileList = createFileList(
          resolved.sourceDir,
          resolved.include ?? [...DEFAULT_INCLUDE],
          resolved.exclude,
          resolved.ignore,
        );
        for (const [relativePath, filepath] of Object.entries(fileList)) {
          try {
            const processed = await preprocessHtmlFile(filepath, resolved.indexConfig, {
              transformPage: resolved.transformPage,
              functions: resolved.functions,
              relativePath,
              indexName: name,
              entitiesAliasMaps: Object.keys(aliasMaps).length ? aliasMaps : undefined,
            });
            if (processed === null) {
              // transformPage returned null: page is excluded from the index.
              log.info(`[${name}] Skipping ${relativePath} (transformPage returned null)`);
            } else {
              pages.push({ relativePath, filepath, contents: [processed] });
            }
          } catch (e) {
            log.error(`Error preprocessing file ${filepath}: ${String(e)}`);
          }
        }
      }
      for (const entry of resolved.sources ?? []) {
        try {
          for (const seg of segmentSources([entry], resolved.outputDir, extractFacets, Object.keys(aliasMaps).length ? aliasMaps : undefined)) {
            pages.push({ relativePath: seg.relativePath, filepath: seg.filepath, contents: [seg.content] });
          }
        } catch (e) {
          log.error(`[${name}] Error segmenting source '${entry.dir}': ${String(e)}`);
        }
      }
      await indexPages(pages, resolved.outputDir, resolved.urlHandling, resolved.pagefindConfig, resolved.facetsConfig ?? null);
      built.push(name);
    } catch (e) {
      failed.push(name);
      log.error(`Index '${name}' failed: ${String(e)}`);
    }
  }

  if (built.length > 0) {
    log.info(`Built ${built.length} index(es): ${built.join(", ")}`);
  }
  if (failed.length > 0) {
    log.error(`Failed ${failed.length} index(es): ${failed.join(", ")}`);
    return 1;
  }
  return 0;
}
