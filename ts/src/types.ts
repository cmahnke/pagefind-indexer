/**
 * Shared types for the TypeScript mirror of indexer/pagefind_indexer.py.
 *
 * The Python implementation is intentionally dynamic (dicts from YAML/JSON).
 * These types model the shapes it actually consumes, while `unknown` is used
 * at the config boundaries so runtime behaviour can match Python exactly
 * (including its quirks, which the parity tests pin down).
 */

/** A config selector definition: string, or single-key dict. */
export type SelectorDef = string | { [selector: string]: unknown };

/** Enrichment function definition (dict value in a selector definition). */
export interface FunctionDef {
  /**
   * Built-in/plugin name, or (JS/TS configs only) the function itself.
   * See IndexerConfig.functions for registering named custom functions.
   */
  function: string | EnrichmentFunction;
  args?: unknown;
}

export type IndexSectionDef = SelectorDef[];

/**
 * The `index:` section of the config (passed as `config` to
 * preprocess_html_file in Python). Keys are Pagefind attribute names such as
 * "body", "ignore", "weight", "index-attrs", "meta", "filter", "sort".
 */
export type IndexConfig = Record<string, unknown>;

/** Full indexer config file shape. */
export interface IndexerConfig {
  /** Per-index name for multi-index configs (default `index-<n>`). */
  name?: string;
  files?: {
    source?: string;
    output?: string;
    include?: string[];
    exclude?: string[];
    [key: string]: unknown;
  };
  content?: {
    ignore?: string | string[];
    [key: string]: unknown;
  };
  index?: IndexConfig;
  pagefind?: PagefindIndexConfig;
  url_handling?: string;
  /**
   * Per-page transformation hook (TypeScript implementation only; a JS/TS
   * config file may define it, YAML/JSON configs cannot). Runs after the
   * built-in `index:` preprocessing, before the page is added to the index.
   * See TransformPageFunction.
   */
  transformPage?: TransformPageFunction | undefined;
  /**
   * Custom enrichment functions for this index (TypeScript
   * implementation only; JS/TS configs only), keyed by the name used
   * as `function: "<name>"` in `index:` selector definitions. Entries
   * shadow built-ins of the same name for this index only. Custom
   * functions receive dict `args` as a single options object:
   * `(node, args) => …` (array args are spread positionally).
   * See EnrichmentFunction and docs/config.md ("Custom enrichment
   * functions (plugins)").
   */
  functions?: Record<string, EnrichmentFunction> | undefined;
  /** Multi-index form: list of full per-index configs (no inheritance). */
  indexes?: IndexerConfig[];
  [key: string]: unknown;
}

/** Result of loading a config file. `undefined` mirrors Python returning None. */
export type LoadedConfig = IndexerConfig | undefined;

/** Node accepted by enrichment functions. In Python these are bs4 Tags. */
export interface EnrichmentNode {
  /** Text content (Python: node.text). */
  readonly text: string;
  /** Tag name, lower-cased in the Python parser (e.g. "div"). */
  readonly name: string;
  hasAttr(attr: string): boolean;
  getAttr(attr: string): string | string[] | undefined;
}

/** Signature of built-in enrichment functions (Python globals()). */
export type EnrichmentFunction = (
  node: EnrichmentNode,
  ...args: unknown[]
) => string | null | undefined | Promise<string | null | undefined>;

/**
 * One element of a page being transformed (see TransformPageFunction).
 * A deliberately small, library-agnostic view implemented internally
 * over the HTML parser (cheerio today): config authors never depend on
 * the parser library directly. Handles are live views of the underlying
 * nodes — mutations show up in later find()/html() calls, and a handle
 * obtained before remove() keeps referencing the detached node.
 *
 * PageElement extends EnrichmentNode, so built-in enrichment functions
 * imported from "pagefind-indexer" (extract, typeFn, variants,
 * gndType, gndVariants) accept PageElement handles directly, e.g.
 * inside transformPage. Note getAttr() follows EnrichmentNode
 * semantics (`class` split into tokens) while attr() stays raw.
 */
export interface PageElement extends EnrichmentNode {
  /** Inner HTML of the element. */
  readonly html: string;
  /** Replace inner content with raw HTML (parsed as markup). */
  setHtml(html: string): void;
  /** Replace inner content with text (markup-significant chars escaped). */
  setText(text: string): void;
  /** Append raw HTML (parsed as markup) as new children. */
  appendHtml(html: string): void;
  /** Raw attribute value (`class` is NOT split, unlike EnrichmentNode). */
  attr(name: string): string | undefined;
  setAttr(name: string, value: string): void;
  removeAttr(name: string): void;
  hasClass(cls: string): boolean;
  addClass(cls: string): void;
  removeClass(cls: string): void;
  /** Detach this element (and its subtree) from the document. */
  remove(): void;
  /**
   * Unique CSS selector for this element (mirrors the
   * `generate_css_selector` enrichment function), or null when no
   * unique selector could be generated for it.
   */
  generateCssSelector(): string | null;
  /** Descendant elements matching a CSS selector (excludes self). */
  find(selector: string): PageElement[];
  /** First descendant matching a CSS selector, if any. */
  findOne(selector: string): PageElement | undefined;
}

/**
 * The page being transformed (see TransformPageFunction): a small,
 * library-agnostic document view implemented internally over the HTML
 * parser (cheerio today). Invalid CSS selectors throw, which the caller
 * handles like any other per-file preprocessing error.
 */
export interface PageDocument {
  /** All elements matching a CSS selector, in document order. */
  find(selector: string): PageElement[];
  /** First element matching a CSS selector, if any. */
  findOne(selector: string): PageElement | undefined;
  /** Serialize the whole (possibly mutated) document to HTML. */
  html(): string;
}

/** Context passed to a transformPage hook for the page being processed. */
export interface TransformContext {
  /** Absolute or source-joined path of the source HTML file. */
  filepath: string;
  /** Path relative to the index source directory. */
  relativePath: string;
  /** Page language (from `<html lang>`, default otherwise). */
  lang: string;
  /** Name of the index being built (e.g. "blog", "index-1"). */
  indexName: string;
}

/**
 * Per-page transformation hook for JS/TS configs (TypeScript
 * implementation only). Runs after the built-in `index:` preprocessing
 * and before the page is added to the Pagefind index.
 *
 * Return value:
 * - `undefined`/`void`: index the (possibly mutated) document as-is.
 * - `string`: use it verbatim as the page HTML (document mutations made
 *   through `doc` are ignored; either mutate or return, not both).
 * - `null`: skip this page entirely (it is not added to the index).
 *
 * Throwing skips only this file (logged as a preprocessing error), in
 * line with the existing per-file error handling.
 */
export type TransformPageFunction = (
  doc: PageDocument,
  ctx: TransformContext,
) => void | string | null | Promise<void | string | null>;

/** Pagefind service config (pagefind.index.IndexConfig). */
export interface PagefindIndexConfig {
  root_selector?: string | null;
  exclude_selectors?: string[] | null;
  force_language?: string | null;
  verbose?: boolean | null;
  logfile?: string | null;
  keep_index_url?: boolean | null;
  write_playground?: boolean | null;
  include_characters?: string | null;
  max_fragments?: number | null;
  output_path?: string | null;
  [key: string]: unknown;
}
