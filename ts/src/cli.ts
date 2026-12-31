import { join } from "node:path";
import { log, setLogLevel } from "./log.js";
import {
  ConfigError,
  loadAllConfigs,
  normalizeIndexes,
  normalizePagefindConfig,
  type NamedIndex,
} from "./config.js";
import { createFileList } from "./files.js";
import { getRedirectUrl, preprocessHtmlFile } from "./preprocessor.js";
import { PagefindIndex } from "./service.js";
import { setRateLimit } from "./wikidata.js";
import type { IndexerConfig, PagefindIndexConfig } from "./types.js";

export const DEFAULT_INCLUDE = ["**/*.htm", "**/*.html"];

export interface Page {
  relativePath: string;
  filepath: string;
  contents: string[];
}

export function first(page: Page): string {
  return page.contents[0]!;
}

export async function indexPages(
  pages: Page[],
  outputDir: string,
  urlHandling = "default",
  pagefindConfig: PagefindIndexConfig | null = null,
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
}

export interface ResolvedIndex {
  sourceDir: string;
  outputDir: string;
  include: string[];
  exclude: string[] | null;
  ignore: string | string[] | null;
  urlHandling: string;
  pagefindConfig: PagefindIndexConfig;
  indexConfig: Record<string, unknown>;
}

/**
 * Mirror of Python resolve_index(). Precedence: CLI flag >
 * files.source/files.output > default (<source>/pagefind). applyCli=false
 * ignores CLI values (all but first selected index). Throws ConfigError
 * (or Error("'content'") mirror) on missing required sections.
 */
export function resolveIndex(
  config: IndexerConfig,
  cliSource?: string,
  cliOutput?: string,
  applyCli = true,
): ResolvedIndex {
  if (!config || !("files" in config) || config.files === undefined) {
    throw new ConfigError("No file section in config!");
  }
  const filesCfg = config.files;

  let sourceDir: string | undefined;
  if (applyCli && cliSource !== undefined) {
    sourceDir = String(cliSource);
  } else if (filesCfg.source !== undefined) {
    sourceDir = String(filesCfg.source);
  }
  if (sourceDir === undefined) {
    throw new ConfigError("No source directory configured (set files.source or -s/--source)");
  }

  let outputDir: string;
  if (applyCli && cliOutput !== undefined) {
    outputDir = String(cliOutput);
  } else if (filesCfg.output !== undefined) {
    outputDir = String(filesCfg.output);
  } else {
    outputDir = join(sourceDir, "pagefind");
  }

  const include = (filesCfg.include as string[] | undefined) ?? [...DEFAULT_INCLUDE];
  const exclude = (filesCfg.exclude as string[] | undefined) ?? null;

  const contentSection = (config as Record<string, unknown>).content as Record<string, unknown> | undefined;
  if (contentSection === undefined) {
    // Mirror Python KeyError("content") — see resolve_index() note.
    throw new Error("'content'");
  }
  const ignore = ("ignore" in contentSection ? (contentSection.ignore as string | string[]) : null);

  let urlHandling = (config.url_handling as string | undefined) ?? "default";
  if (urlHandling !== "default" && urlHandling !== "redirect") {
    log.warning(`Unknown url_handling option '${urlHandling}', falling back to 'default'`);
    urlHandling = "default";
  }

  if (!("index" in config) || config.index === undefined) {
    throw new ConfigError("No index section in config!");
  }

  return {
    sourceDir,
    outputDir,
    include,
    exclude,
    ignore,
    urlHandling,
    pagefindConfig: normalizePagefindConfig((config as Record<string, unknown>).pagefind),
    indexConfig: config.index as Record<string, unknown>,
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
  source?: string;
  config: string;
  output?: string;
  /** Repeatable --index NAME values; undefined = all indexes. */
  index?: string[];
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
  -c, --config CONFIG  File containing configuration (JSON or YAML)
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
  return { source, config: config!, output, index, limit, debug };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);

  if (args.debug) {
    setLogLevel("DEBUG");
  }

  let named: NamedIndex[];
  let selected: NamedIndex[];
  try {
    const rawEntries = loadAllConfigs(args.config);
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

  // Duplicate output warning across the selected indexes.
  const seenOutputs = new Map<string, string>();
  for (const { name, config } of selected) {
    const filesOut = config.files?.output;
    if (filesOut !== undefined) {
      const prev = seenOutputs.get(filesOut);
      if (prev !== undefined) {
        log.warning(
          `Indexes '${prev}' and '${name}' share output directory '${filesOut}'; the later build will overwrite the earlier one`,
        );
      } else {
        seenOutputs.set(filesOut, name);
      }
    }
  }

  const built: string[] = [];
  const failed: string[] = [];

  for (let pos = 0; pos < selected.length; pos++) {
    const { name, config } = selected[pos]!;
    const isFirst = pos === 0;
    if (!isFirst && (args.output !== undefined || args.source !== undefined)) {
      log.warning(
        `CLI -o/-s apply to the first selected index ('${selected[0]!.name}') only; index '${name}' uses its configured paths`,
      );
    }
    try {
      const resolved = resolveIndex(config, args.source, args.output, isFirst);
      log.info(`[${name}] Starting Pagefind indexing for '${resolved.sourceDir}'...`);
      log.info(`[${name}] Output directory: '${resolved.outputDir}'`);
      log.info(`Using configuration from: '${args.config}'`);
      log.info(`[${name}] URL handling strategy: '${resolved.urlHandling}'`);

      const fileList = createFileList(
        resolved.sourceDir,
        resolved.include,
        resolved.exclude,
        resolved.ignore,
      );

      const pages: Page[] = [];
      for (const [relativePath, filepath] of Object.entries(fileList)) {
        try {
          pages.push({
            relativePath,
            filepath,
            contents: [await preprocessHtmlFile(filepath, resolved.indexConfig)],
          });
        } catch (e) {
          log.error(`Error preprocessing file ${filepath}: ${String(e)}`);
        }
      }
      await indexPages(pages, resolved.outputDir, resolved.urlHandling, resolved.pagefindConfig);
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
