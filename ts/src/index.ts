export { main, indexPages, parseArgs, resolveIndex, selectIndexes, isPathInside, DEFAULT_INCLUDE } from "./cli.js";
export type { CliArgs, Page, ResolvedIndex } from "./cli.js";
export {
  ConfigError,
  loadConfig,
  loadAllConfigs,
  normalizeIndexes,
  flattenConfigDocs,
  normalizePagefindConfig,
  PAGEFIND_CONFIG_KEYS,
} from "./config.js";
export type { NamedIndex } from "./config.js";
export { createFileList, purePathMatch, purePathFullMatch } from "./files.js";
export { log, setLogLevel, getExecutable } from "./log.js";
export {
  getRedirectUrl,
  sedStyleReplace,
  extract,
  generateCssSelector,
  preprocessHtml,
  preprocessHtmlFile,
  parseHtml,
  enrichmentFunctions,
  clearWarnedSelectors,
  DATA_ATTRIBUTE_PREFIX,
  DEFAULT_LANG,
} from "./preprocessor.js";
export { PagefindIndex, PagefindService } from "./service.js";
export {
  getLabels,
  getBaseType,
  typeFn,
  variants,
  setRateLimit,
  getRateLimit,
  clearWikidataCache,
  wikidataCache,
  WIKIDATA_ENDPOINT,
} from "./wikidata.js";
export type {
  IndexerConfig,
  IndexConfig,
  LoadedConfig,
  PagefindIndexConfig,
  EnrichmentNode,
  EnrichmentFunction,
  SelectorDef,
} from "./types.js";
