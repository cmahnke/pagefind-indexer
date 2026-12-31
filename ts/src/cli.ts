import { join } from "node:path";
import { log, setLogLevel } from "./log.js";
import { loadConfig, normalizePagefindConfig } from "./config.js";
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
  const idx = await PagefindIndex.open(
    pagefindConfig && Object.keys(pagefindConfig).length > 0 ? pagefindConfig : null,
  );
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

export interface CliArgs {
  source?: string;
  config: string;
  output?: string;
  limit: number;
  debug: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  let source: string | undefined;
  let config: string | undefined;
  let output: string | undefined;
  let limit = 1;
  let debug = false;

  const usage = `usage: pagefind-indexer [-s SOURCE] -c CONFIG [-o OUTPUT] [-l LIMIT] [-d] [-h]

Index page

options:
  -s, --source SOURCE  The source directory containing HTML files to be indexed (default: None)
  -c, --config CONFIG  File containing configuration (JSON or YAML)
  -o, --output OUTPUT  The directory where Pagefind will write its index files. Defaults to a 'pagefind' subdirectory within the source directory. (default: None)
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
  return { source, config: config!, output, limit, debug };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);

  if (args.debug) {
    setLogLevel("DEBUG");
  }

  const config: IndexerConfig | undefined = loadConfig(args.config);
  if (config === undefined) {
    throw new Error("Failed to load config!");
  }
  if (!("files" in config) || config.files === undefined) {
    throw new Error("No file section in config!");
  }

  let sourceDir: string | undefined;
  if ("source" in config.files && config.files.source !== undefined) {
    sourceDir = config.files.source;
  } else if (args.source !== undefined) {
    sourceDir = args.source;
  }

  let outputDir: string | undefined;
  if ("output" in config.files && config.files.output !== undefined) {
    outputDir = config.files.output;
  } else if (args.output !== undefined) {
    outputDir = args.output;
  }

  if (outputDir === undefined) {
    outputDir = join(sourceDir!, "pagefind");
  }

  let include: string[] = [...DEFAULT_INCLUDE];
  if ("include" in config.files && config.files.include !== undefined) {
    include = config.files.include as string[];
  }
  let exclude: string[] | null = null;
  if ("exclude" in config.files && config.files.exclude !== undefined) {
    exclude = config.files.exclude as string[];
  }

  let ignore: string | string[] | null = null;
  // Mirror Python: config["content"]["ignore"] — KeyError if content missing.
  // (The Python behaviour is a bug; the TS mirror reproduces the lookup so
  // parity tests can pin it, but main() surfaces it as an error either way.)
  const contentSection = (config as Record<string, unknown>).content as Record<string, unknown> | undefined;
  if (contentSection === undefined) {
    throw new Error("'content'");
  }
  if ("ignore" in contentSection) {
    ignore = contentSection.ignore as string | string[];
  }

  let urlHandling = (config.url_handling as string | undefined) ?? "default";
  if (urlHandling !== "default" && urlHandling !== "redirect") {
    log.warning(`Unknown url_handling option '${urlHandling}', falling back to 'default'`);
    urlHandling = "default";
  }

  const pagefindConfig = normalizePagefindConfig(
    (config as Record<string, unknown>).pagefind,
  );

  setRateLimit(args.limit);

  log.info(`Starting Pagefind indexing for '${sourceDir}'...`);
  log.info(`Output directory: '${outputDir}'`);
  log.info(`Using configuration from: '${args.config}'`);
  log.info(`URL handling strategy: '${urlHandling}'`);

  const fileList = createFileList(sourceDir!, include, exclude, ignore);
  const indexConfig = config.index as Record<string, unknown>;

  const pages: Page[] = [];
  for (const [relativePath, filepath] of Object.entries(fileList)) {
    try {
      pages.push({
        relativePath,
        filepath,
        contents: [await preprocessHtmlFile(filepath, indexConfig)],
      });
    } catch (e) {
      log.error(`Error preprocessing file ${filepath}: ${String(e)}`);
    }
  }
  await indexPages(pages, outputDir!, urlHandling, pagefindConfig);
}
