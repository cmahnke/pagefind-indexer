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
  function: string;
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
  /** Multi-index form: list of full per-index configs (no inheritance). */
  indexes?: IndexerConfig[];
  [key: string]: unknown;
}

/** Result of loading a config file. `undefined` mirrors Python returning None. */
export type LoadedConfig = IndexerConfig | undefined;

/** Node accepted by enrichment functions. In Python these are bs4 Tags. */
export interface EnrichmentNode {
  /** Text content (Python: node.text). */
  text: string;
  /** Tag name, lower-cased in the Python parser (e.g. "div"). */
  name: string;
  hasAttr(attr: string): boolean;
  getAttr(attr: string): string | string[] | undefined;
}

/** Signature of built-in enrichment functions (Python globals()). */
export type EnrichmentFunction = (
  node: EnrichmentNode,
  ...args: unknown[]
) => string | null | undefined | Promise<string | null | undefined>;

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
