import * as cheerio from "cheerio";
import { type Element } from "domhandler";
import { ElementType } from "domelementtype";
import { readFileSync } from "node:fs";
import { log } from "./log.js";
import { typeFn, variants } from "./wikidata.js";
import { gndType, gndVariants } from "./gnd.js";
import { germanDate, normalize } from "./facets.js";
import type {
  EnrichmentFunction,
  EnrichmentNode,
  IndexConfig,
  PageDocument,
  PageElement,
  TransformContext,
  TransformPageFunction,
} from "./types.js";

/**
 * Mirror of indexer/pagefind_indexer.py preprocessing:
 *   - get_redirect_url
 *   - sed_style_replace / extract / generate_css_selector
 *   - preprocess_html_file (add_meta / add_attr / expand_args)
 *
 * Parsing: Python uses BeautifulSoup with "html.parser". The TS mirror uses
 * cheerio (htmlparser2). The trees agree on well-formed input; differences
 * in serialization (attribute order, void-element formatting) do not affect
 * Pagefind, which re-parses the output. Parity tests compare the *parsed*
 * attribute/text results, not raw bytes.
 *
 * Two Python quirks are reproduced faithfully (and pinned by tests):
 *   1. `expand_args` uses Python str.format(**ctx): a `{lang}` placeholder is
 *      replaced; a missing key raises KeyError, which the caller catches and
 *      logs as a failed enrichment call. Non-string arg values (e.g. YAML
 *      booleans for ignore_unchanged) raise AttributeError in Python
 *      ('bool' object has no attribute 'format'); the TS mirror raises the
 *      same way so the error path is exercised identically.
 *   2. `generate_css_selector` escapes a leading-digit id/class token as
 *      "\49\50\51" (hex escapes without a terminating space), which soupsieve
 *      then parses as different characters, so verification fails and the
 *      function returns None. Reproduced by using CSS.escape-free manual
 *      escaping identical to the Python code, and validating with cheerio.
 */

export const DATA_ATTRIBUTE_PREFIX = "data-pagefind-";
export const DEFAULT_LANG = "de";

export const warnedSelectors = new Set<string>();

/** Test hook: reset the module-level warned-selectors set. */
export function clearWarnedSelectors(): void {
  warnedSelectors.clear();
}

export function getRedirectUrl(htmlContent: string): string | null {
  const $ = cheerio.load(htmlContent, { xml: false });
  const meta = $("meta").filter((_, el) => {
    const v = $(el).attr("http-equiv");
    return v !== undefined && /^refresh$/i.test(v);
  })[0];
  if (meta && $(meta).attr("content") !== undefined) {
    const content = $(meta).attr("content")!;
    const match = content.match(/url\s*=\s*(?:["'](.*?)["']|([^;]+))/i);
    if (match) {
      return match[1] !== undefined ? match[1] : match[2]!.trim();
    }
  }
  return null;
}

/**
 * Shared EnrichmentNode.getAttr implementation (`class` split into
 * tokens, matching BeautifulSoup's multi-valued attribute handling).
 * PageElement.attr() intentionally stays raw; getAttr() uses this.
 */
function getAttrValue(
  $: cheerio.CheerioAPI,
  el: Element,
  attr: string,
): string | string[] | undefined {
  const v = $(el).attr(attr);
  if (v === undefined) return undefined;
  if (attr === "class") return v.split(/\s+/).filter((c) => c !== "");
  return v;
}

/** Node adapter: exposes the EnrichmentNode interface over a cheerio element. */
function adaptNode($: cheerio.CheerioAPI, el: Element): EnrichmentNode & { _el: Element; _$: cheerio.CheerioAPI } {
  return {
    _el: el,
    _$: $,
    get text(): string {
      return $(el).text();
    },
    get name(): string {
      return el.tagName.toLowerCase();
    },
    hasAttr(attr: string): boolean {
      return $(el).attr(attr) !== undefined;
    },
    getAttr(attr: string): string | string[] | undefined {
      return getAttrValue($, el, attr);
    },
  };
}

/**
 * PageElement adapter over a cheerio element (internal; config authors
 * only ever see the PageElement interface from types.ts). Handles are
 * live views: mutations land on the underlying node immediately.
 */
function adaptElement($: cheerio.CheerioAPI, el: Element): PageElement {
  const wrap = (nodes: Element[]): PageElement[] => nodes.map((n) => adaptElement($, n));
  return {
    get name(): string {
      return el.tagName.toLowerCase();
    },
    get text(): string {
      return $(el).text();
    },
    get html(): string {
      return $(el).html() ?? "";
    },
    setHtml(html: string): void {
      $(el).html(html);
    },
    setText(text: string): void {
      $(el).text(text);
    },
    appendHtml(html: string): void {
      $(el).append(html);
    },
    attr(name: string): string | undefined {
      return $(el).attr(name);
    },
    setAttr(name: string, value: string): void {
      $(el).attr(name, value);
    },
    removeAttr(name: string): void {
      $(el).removeAttr(name);
    },
    hasAttr(name: string): boolean {
      return $(el).attr(name) !== undefined;
    },
    getAttr(name: string): string | string[] | undefined {
      return getAttrValue($, el, name);
    },
    hasClass(cls: string): boolean {
      return $(el).hasClass(cls);
    },
    addClass(cls: string): void {
      $(el).addClass(cls);
    },
    removeClass(cls: string): void {
      $(el).removeClass(cls);
    },
    remove(): void {
      $(el).remove();
    },
    generateCssSelector(): string | null {
      return generateCssSelector($, el);
    },
    find(selector: string): PageElement[] {
      return wrap($(el).find<Element>(selector).toArray());
    },
    findOne(selector: string): PageElement | undefined {
      const first = $(el).find<Element>(selector).toArray()[0];
      return first === undefined ? undefined : adaptElement($, first);
    },
  };
}

/** PageDocument adapter over a cheerio instance (internal, see adaptElement). */
function adaptDocument($: cheerio.CheerioAPI): PageDocument {
  const wrap = (nodes: Element[]): PageElement[] => nodes.map((n) => adaptElement($, n));
  return {
    find(selector: string): PageElement[] {
      return wrap($(selector).toArray() as Element[]);
    },
    findOne(selector: string): PageElement | undefined {
      const first = $(selector).toArray()[0] as Element | undefined;
      return first === undefined ? undefined : adaptElement($, first);
    },
    html(): string {
      return $.html();
    },
  };
}

/** Optional per-page transform hook plumbing for preprocessHtml(File). */
export interface PreprocessHtmlOptions {
  /** JS/TS-config transform hook (see TransformPageFunction). */
  transformPage?: TransformPageFunction | undefined;
  /** Per-index custom enrichment functions (JS/TS configs only). */
  functions?: Record<string, EnrichmentFunction> | undefined;
  /** Source file path for the hook's TransformContext. */
  filepath?: string | undefined;
  /** Source-relative path for the hook's TransformContext. */
  relativePath?: string | undefined;
  /** Index being built, for the hook's TransformContext. */
  indexName?: string | undefined;
  /** Alias maps (facets.entities table): filter values from enrichment
   *  functions are canonicalized through these before being written. */
  entitiesAliasMaps?: Record<string, Record<string, string>> | undefined;
}

export function sedStyleReplace(input: string, pattern: string): string {
  if (!(pattern.startsWith("s") && pattern.length >= 6 && pattern.endsWith("g"))) {
    throw new Error(`Malformed ${pattern}`);
  }
  const sep = pattern[1]!;
  if (pattern.split(sep).length - 1 !== 3) {
    throw new Error(`Not a valid pattern ${pattern}`);
  }
  const rest1 = pattern.slice(2);
  const idx1 = rest1.indexOf(sep);
  const search = rest1.slice(0, idx1);
  const rest2 = rest1.slice(idx1 + 1);
  const idx2 = rest2.indexOf(sep);
  const replaceRaw = rest2.slice(0, idx2);
  const rest = rest2.slice(idx2 + 1);
  if (!search || rest !== "g") {
    throw new Error(`Not a valid pattern ${pattern}`);
  }
  // Python: replace = replace.replace("$", "\\") then re.sub with MULTILINE.
  // Convert sed-style $1 / $& etc. to JS replacement syntax.
  const replace = replaceRaw.replace(/\$/g, "\\").replace(/\\([0-9])/g, "$$$1");
  const re = new RegExp(search, "gm");
  return input.replace(re, replace);
}

export function extract(
  node: EnrichmentNode,
  attribute: string | null = null,
  pattern: string | null = null,
  ignoreUnchanged: boolean | string = false,
): string {
  let text: string;
  if (attribute === null) {
    text = node.text;
  } else if (node.hasAttr(attribute)) {
    const v = node.getAttr(attribute);
    text = Array.isArray(v) ? v.join(" ") : (v ?? "");
  } else {
    log.warning(`Attribute ${attribute} not set on ${node.name}`);
    text = "";
  }
  if (typeof text !== "string") {
    text = String(text);
  }

  let replacedText: string;
  if (pattern !== null) {
    replacedText = sedStyleReplace(text, pattern);
    // Python: `if text == replaced_text and ignore_unchanged:` — truthiness
    // check, so the string "true" shipped in the example YAML also works.
    if (text === replacedText && ignoreUnchanged) {
      replacedText = "";
    }
  } else {
    replacedText = text;
  }
  log.debug(`Extracting node, attribute ${attribute}, pattern ${pattern}, result: '${text}'`);
  return replacedText;
}

function escapeSelectorToken(selector: string): string {
  const numericPattern = /^(\d+).*$/;
  let out = selector;
  const m = out.match(numericPattern);
  if (m) {
    const digits = m[1]!;
    const escaped = Array.from(digits)
      .map((c) => "\\" + c.codePointAt(0)!.toString())
      .join("");
    out = escaped + out.slice(digits.length);
  }
  for (const [k, v] of [
    [".", "\\."],
    [":", "\\:"],
  ] as const) {
    out = out.split(k).join(v);
  }
  return out;
}

export function generateCssSelector(
  $: cheerio.CheerioAPI,
  nodeEl: Element,
): string | null {
  const nodeName = nodeEl.tagName.toLowerCase();
  if (!nodeName || nodeName.startsWith("!")) {
    return null;
  }

  // Ancestor chain (Python find_parents, excluding [document]).
  const ancestors: Element[] = [];
  let parent: Element | null =
    nodeEl.parent && nodeEl.parent.type === ElementType.Tag ? (nodeEl.parent) : null;
  while (parent && parent.type === ElementType.Tag) {
    ancestors.push(parent);
    parent =
      parent.parent && parent.parent.type === ElementType.Tag ? (parent.parent) : null;
  }
  ancestors.reverse();
  const pathNodes = [...ancestors, nodeEl];

  const selectorParts: string[] = [];
  for (const current of pathNodes) {
    const name = current.tagName.toLowerCase();
    let part = name;

    const id = $(current).attr("id");
    const cls = $(current).attr("class");
    if (id) {
      part += `#${escapeSelectorToken(id)}`;
    } else if (cls) {
      const classes = cls.split(/\s+/).filter((c) => c !== "").map((c) => escapeSelectorToken(c));
      part += "." + classes.join(".");
    }

    const parentEl = current.parent;
    if (parentEl && parentEl.type === ElementType.Tag && name !== "html") {
      const siblings = (parentEl.children ?? []).filter(
        (s): s is Element => s.type === ElementType.Tag && s.tagName.toLowerCase() === name,
      );
      if (siblings.length > 1) {
        const idx = siblings.indexOf(current);
        if (idx >= 0) {
          part += `:nth-of-type(${idx + 1})`;
        }
      }
    } else if (parentEl && parentEl.type === ElementType.Root && name !== "html") {
      // Python: current_node.parent is the [document] soup for <html> only;
      // other top-level elements still get nth-of-type. <html> is the only
      // element whose parent is the document root in a full document, so
      // this branch is effectively unreachable for well-formed pages.
    }
    selectorParts.push(part);
  }

  const fullSelector = selectorParts.join(" > ");

  // Python: root_document = node.find_parent(None) -> topmost *Tag* ancestor.
  const topmost =
    ancestors.length > 0 ? ancestors[0]! : nodeEl;
  try {
    const found = $(topmost).find<Element>(fullSelector).toArray();
    // Also consider the topmost element itself matching (when selector
    // describes a path starting at an ancestor of topmost's parent).
    const selfMatch = $(topmost).is(fullSelector) ? [topmost] : [];
    const all = [...selfMatch, ...found];
    if (all.length === 1 && all[0] === nodeEl) {
      return fullSelector;
    }
    return null;
  } catch (e) {
    const firstLine = String(e).split("\n")[0]!;
    if (!warnedSelectors.has(firstLine)) {
      warnedSelectors.add(firstLine);
      log.warning(
        `Skipping malformed CSS selector '${fullSelector}' for element '${nodeName}': ${String(e)} (further identical warnings suppressed)`,
      );
    }
    return null;
  }
}

/** Built-in enrichment functions, keyed as in Python globals(). */
export const enrichmentFunctions: Record<string, EnrichmentFunction> = {
  extract: (node, attribute, pattern, ignoreUnchanged) =>
    extract(
      node,
      (attribute as string | null | undefined) ?? null,
      (pattern as string | null | undefined) ?? null,
      (ignoreUnchanged as boolean | string | undefined) ?? false,
    ),
  type: (node, attribute, lang) =>
    typeFn(node, (attribute as string | null | undefined) ?? "data-wikidata-entity", (lang as string | undefined) ?? "en"),
  variants: (node, attribute, lang) =>
    variants(node, (attribute as string | null | undefined) ?? "data-wikidata-entity", (lang as string | undefined) ?? "en"),
  gnd_type: (node, attribute, lang) =>
    gndType(node, (attribute as string | null | undefined) ?? "data-gnd-entity", (lang as string | undefined) ?? "de"),
  gnd_variants: (node, attribute, lang) =>
    gndVariants(node, (attribute as string | null | undefined) ?? "data-gnd-entity", (lang as string | undefined) ?? "de"),
  normalize: (node, attribute) =>
    normalize(node, (attribute as string | null | undefined) ?? null),
  german_date: (node, attribute, mode) =>
    germanDate(node, (attribute as string | null | undefined) ?? null, (mode as string | undefined) ?? "iso"),
  generate_css_selector: (node) => {
    const adapted = node as EnrichmentNode & { _el: Element; _$: cheerio.CheerioAPI };
    if (!adapted._el || !adapted._$) return null;
    return generateCssSelector(adapted._$, adapted._el);
  },
};

/** Python str.format(**ctx) for the subset used here ("{lang}" placeholders). */
function pythonFormat(template: string, ctx: Record<string, string>): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, key: string) => {
    if (!(key in ctx)) {
      throw new Error(`'${key}'`);
    }
    return ctx[key]!;
  });
}

function expandArgs(args: unknown, ctx: Record<string, string>): unknown {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      if (typeof v !== "string") {
        // Python: i[1].format(**ctx) -> AttributeError on non-strings.
        throw new Error(`'${typeof v}' object has no attribute 'format'`);
      }
      out[k] = pythonFormat(v, ctx);
    }
    return out;
  }
  if (Array.isArray(args)) {
    return args.map((e) => {
      if (typeof e !== "string") {
        throw new Error(`'${typeof e}' object has no attribute 'format'`);
      }
      return pythonFormat(e, ctx);
    });
  }
  if (typeof args !== "string") {
    throw new Error(`'${typeof args}' object has no attribute 'format'`);
  }
  return pythonFormat(args, ctx);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Python str() for YAML scalar values, used where the Python code assigns
 * config values (e.g. weights) directly to attributes. JS loses the
 * int/float distinction ("7.0" -> 7); Python renders floats with a trailing
 * ".0" (str(7.0) == "7.0", str(1) == "1"). Non-integers render identically.
 */
function pythonStr(v: unknown): string {
  if (typeof v === "number") {
    if (Number.isInteger(v) && Number.isFinite(v)) {
      // YAML parser already collapsed 7.0 to 7, so integers that came from
      // float literals are indistinguishable from int literals here;
      // render the float form when the value is integral.
      return `${v}.0`;
    }
    return String(v);
  }
  if (v === true) return "True";
  if (v === false) return "False";
  if (v === null || v === undefined) return "None";
  // Mirror Python str() for remaining (object) values from YAML args.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  return String(v);
}

/**
 * Kwargs binding for built-in enrichment functions: maps a config
 * `args:` dict to positional parameters, mirroring each Python
 * function's signature defaults (Python gets these free via **kwargs
 * binding; TS dispatch is manual, so every built-in needs an entry
 * here — see "Adding external enrichment providers" in AGENTS.md).
 * extract(node, attribute=None, pattern=None, ignore_unchanged=False),
 * type/variants(node, attribute="data-wikidata-entity", lang="en"),
 * gnd_type/gnd_variants(node, attribute="data-gnd-entity", lang="de"),
 * normalize(node, attribute=None), german_date(node, attribute=None, mode="iso"),
 * generate_css_selector(node).
 */
const BUILTIN_KWARGS_BINDING: Record<
  string,
  (keyword: Record<string, unknown>) => unknown[]
> = {
  extract: (keyword) => [
    keyword.attribute ?? null,
    keyword.pattern ?? null,
    keyword.ignore_unchanged ?? false,
  ],
  type: (keyword) => [keyword.attribute ?? "data-wikidata-entity", keyword.lang ?? "en"],
  variants: (keyword) => [keyword.attribute ?? "data-wikidata-entity", keyword.lang ?? "en"],
  gnd_type: (keyword) => [keyword.attribute ?? "data-gnd-entity", keyword.lang ?? "de"],
  gnd_variants: (keyword) => [keyword.attribute ?? "data-gnd-entity", keyword.lang ?? "de"],
  normalize: (keyword) => [keyword.attribute ?? null],
  german_date: (keyword) => [keyword.attribute ?? null, keyword.mode ?? "iso"],
  generate_css_selector: () => [],
};

/** A config `function:` reference: built-in/plugin name or inline function. */
type FunctionRef = string | EnrichmentFunction;

/**
 * Resolve a selector definition's `function:` value to a FunctionRef.
 * JS/TS configs may supply the function itself; anything else is
 * coerced to a name (preserving the historical not-defined error path
 * for YAML/JSON scalars).
 */
function functionRefOf(valueDef: Record<string, unknown>): FunctionRef {
  const raw: unknown = valueDef.function;
  if (typeof raw === "function") return raw as EnrichmentFunction;
  return String(raw);
}

/** Display name for enrichment-call error logs (string refs unchanged). */
function functionDisplayName(ref: FunctionRef): string {
  return typeof ref === "string" ? ref : ref.name || "anonymous";
}

async function callFunction(
  ref: FunctionRef,
  node: EnrichmentNode,
  positional: unknown[],
  keyword: Record<string, unknown> | null,
  customFunctions?: Record<string, EnrichmentFunction>,
): Promise<string | null | undefined> {
  // Custom/plugin functions (inline or from the per-index `functions:`
  // registry, which shadows built-ins): dict args are passed as a
  // single options object, array args spread positionally.
  if (typeof ref === "function") {
    return keyword !== null ? ref(node, keyword) : ref(node, ...positional);
  }
  const custom = customFunctions?.[ref];
  if (custom !== undefined) {
    return keyword !== null ? custom(node, keyword) : custom(node, ...positional);
  }
  const fn = enrichmentFunctions[ref];
  if (!fn) {
    throw new Error(`name '${ref}' is not defined`);
  }
  if (keyword !== null) {
    // Python **kwargs dispatch: pass known params by name, in the
    // function's declared parameter order, mirroring Python's binding
    // (see BUILTIN_KWARGS_BINDING).
    const bind = BUILTIN_KWARGS_BINDING[ref];
    return bind !== undefined ? fn(node, ...bind(keyword)) : fn(node, ...positional);
  }
  return fn(node, ...positional);
}

/**
 * Mirror of Python preprocess_html_file().
 * `config` is the `index:` section. Returns the modified HTML string,
 * or null when `options.transformPage` returns null (skip this page).
 */
export async function preprocessHtml(
  $: cheerio.CheerioAPI,
  config: IndexConfig,
  options: PreprocessHtmlOptions = {},
): Promise<string | null> {
  const langEls = $("html[lang]").toArray();
  let lang: string;
  if (langEls.length > 0 && $(langEls[0]).attr("lang")) {
    lang = $(langEls[0]).attr("lang")!;
  } else {
    lang = DEFAULT_LANG;
  }
  if (langEls.length > 0) {
    log.info(`Procesing file, language ${lang}`);
  } else {
    log.warning(`Lang tag not found, setting to ${DEFAULT_LANG}`);
    lang = DEFAULT_LANG;
  }
  const ctx: Record<string, string> = { lang };

  const addMeta = async (
    el: Element,
    attr: string,
    field: string,
    fieldDef: unknown,
    skipEmpty: boolean,
  ): Promise<void> => {
    let attrVal: string | undefined;
    if (isPlainObject(fieldDef)) {
      const valueDef = Object.values(fieldDef)[0];
      if (isPlainObject(valueDef)) {
        const additionalAttr = `${DATA_ATTRIBUTE_PREFIX}${attr}-${field}`;
        if ($(el).attr(additionalAttr) !== undefined) {
          log.warning(
            `Attribute '${additionalAttr}' already set on element '${el.tagName.toLowerCase()}', skipping`,
          );
          return;
        }
        if ("function" in valueDef) {
          let functionResult: string | null | undefined;
          try {
            const fnRef = functionRefOf(valueDef);
            if ("args" in valueDef) {
              const expanded = expandArgs(valueDef.args, ctx);
              if (isPlainObject(expanded)) {
                functionResult = await callFunction(fnRef, adaptNode($, el), [], expanded, options.functions);
              } else if (Array.isArray(expanded)) {
                functionResult = await callFunction(fnRef, adaptNode($, el), expanded, null, options.functions);
              } else {
                functionResult = await callFunction(fnRef, adaptNode($, el), [expanded], null, options.functions);
              }
            } else {
              functionResult = await callFunction(fnRef, adaptNode($, el), [], null, options.functions);
            }
          } catch (e) {
            log.error(
              `Error calling enrichment function '${functionDisplayName(functionRefOf(valueDef))}' for field '${field}' on element '${el.tagName.toLowerCase()}': ${String(e)}`,
            );
            functionResult = null;
          }
          if (functionResult === null || functionResult === undefined || (skipEmpty && functionResult === "")) {
            // Python also skips when the function returned None.
            return;
          }
          if (attr === "filter" && options.entitiesAliasMaps && typeof functionResult === "string") {
            functionResult = options.entitiesAliasMaps[field]?.[functionResult] ?? functionResult;
          }
          $(el).attr(additionalAttr, String(functionResult));
          attrVal = `${field}[${additionalAttr}]`;
        } else {
          log.warning(`Unsupported dict value definition ${JSON.stringify(valueDef)} `);
          return;
        }
      } else {
        attrVal = field + pythonStr(valueDef);
      }
    } else {
      attrVal = field;
    }

    const targetAttr = DATA_ATTRIBUTE_PREFIX + attr;
    if ($(el).attr(targetAttr) !== undefined) {
      const value = `${$(el).attr(targetAttr)}, ${attrVal}`;
      $(el).attr(targetAttr, value);
    } else if (attrVal !== undefined) {
      $(el).attr(targetAttr, attrVal);
    }
  };

  const addAttr = async (el: Element, attr: string, fieldDef: unknown): Promise<void> => {
    if (typeof fieldDef === "string") {
      $(el).attr(DATA_ATTRIBUTE_PREFIX + attr, "");
    } else if (isPlainObject(fieldDef)) {
      const valueDef = Object.values(fieldDef)[0];
      if (isPlainObject(valueDef)) {
        if ("function" in valueDef) {
          let attrVal: string | null | undefined;
          try {
            const fnRef = functionRefOf(valueDef);
            if ("args" in valueDef && isPlainObject(valueDef.args)) {
              attrVal = await callFunction(fnRef, adaptNode($, el), [], valueDef.args, options.functions);
            } else if ("args" in valueDef && Array.isArray(valueDef.args)) {
              attrVal = await callFunction(fnRef, adaptNode($, el), valueDef.args as unknown[], null, options.functions);
            } else {
              attrVal = await callFunction(fnRef, adaptNode($, el), [], null, options.functions);
            }
          } catch (e) {
            log.error(
              `Error calling enrichment function '${functionDisplayName(functionRefOf(valueDef))}' for attribute '${attr}' on element '${el.tagName.toLowerCase()}': ${String(e)}`,
            );
            return;
          }
          $(el).attr(DATA_ATTRIBUTE_PREFIX + attr, String(attrVal ?? ""));
        } else {
          log.warning(`Unsupported dict value definition ${JSON.stringify(valueDef)} `);
        }
      } else {
        $(el).attr(DATA_ATTRIBUTE_PREFIX + attr, pythonStr(valueDef));
      }
    }
  };

  const addTitle = async (
    el: Element,
    fieldDef: unknown,
  ): Promise<void> => {
    // Explicit sub-result titles (Pagefind 1.6.0): sets data-pagefind-title
    // to the extracted value. Mirrors Python add_title() exactly.
    const target = DATA_ATTRIBUTE_PREFIX + "title";
    if (typeof fieldDef === "string") {
      $(el).attr(target, $(el).text());
    } else if (isPlainObject(fieldDef)) {
      const valueDef = Object.values(fieldDef)[0];
      if (isPlainObject(valueDef)) {
        if ("function" in valueDef) {
          let result: string | null | undefined;
          try {
            const fnRef = functionRefOf(valueDef);
            if ("args" in valueDef) {
              const expanded = expandArgs(valueDef.args, ctx);
              if (isPlainObject(expanded)) {
                result = await callFunction(fnRef, adaptNode($, el), [], expanded, options.functions);
              } else if (Array.isArray(expanded)) {
                result = await callFunction(fnRef, adaptNode($, el), expanded, null, options.functions);
              } else {
                result = await callFunction(fnRef, adaptNode($, el), [expanded], null, options.functions);
              }
            } else {
              result = await callFunction(fnRef, adaptNode($, el), [], null, options.functions);
            }
          } catch (e) {
            log.error(
              `Error calling enrichment function '${functionDisplayName(functionRefOf(valueDef))}' for title on element '${el.tagName.toLowerCase()}': ${String(e)}`,
            );
            return;
          }
          if (result === null || result === undefined || result === "") {
            return;
          }
          $(el).attr(target, String(result));
        } else {
          log.warning(`Unsupported dict value definition ${JSON.stringify(valueDef)} `);
        }
      } else if (
        typeof valueDef === "string" &&
        valueDef.startsWith("[") &&
        valueDef.endsWith("]")
      ) {
        const attrName = valueDef.slice(1, -1);
        const v = $(el).attr(attrName);
        if (v !== undefined) {
          $(el).attr(target, attrName === "class" ? v.split(/\s+/).filter(Boolean).join(" ") : v);
        } else {
          log.warning(`Attribute ${attrName} not set on ${el.tagName.toLowerCase()}`);
        }
      } else {
        $(el).attr(target, pythonStr(valueDef));
      }
    }
  };

  for (const [key, selectorsDef] of Object.entries(config)) {
    const dataAttributeKey = DATA_ATTRIBUTE_PREFIX + key;

    let selectors: unknown[];
    if (typeof selectorsDef === "string") {
      selectors = [selectorsDef];
    } else if (Array.isArray(selectorsDef)) {
      selectors = selectorsDef;
    } else if (isPlainObject(selectorsDef)) {
      if (["meta", "default-meta", "filter", "sort"].includes(key)) {
        for (const [subKey, subSelector] of Object.entries(selectorsDef)) {
          let subSelectors: unknown[];
          if (typeof subSelector === "string") {
            subSelectors = [subSelector];
          } else if (isPlainObject(subSelector)) {
            throw new Error("Wrong datatype, use list instead of dict");
          } else {
            subSelectors = subSelector as unknown[];
          }
          for (const selector of subSelectors) {
            let sel: string;
            if (typeof selector === "string") {
              sel = selector;
            } else if (isPlainObject(selector)) {
              sel = Object.keys(selector)[0]!;
            } else {
              sel = String(selector);
            }
            const elements = $(sel).toArray() as Element[];
            for (const element of elements) {
              const skipEmpty = key === "filter";
              await addMeta(element, key, subKey, selector, skipEmpty);
            }
          }
        }
      }
      continue;
    } else {
      log.warning(
        `Unknown selector definition type for '${key} and dict, maybe selectors need to be given as lsit?': ${typeof selectorsDef}. Skipping.`,
      );
      continue;
    }

    for (const subKey of selectors) {
      let selector: string;
      if (typeof subKey === "string") {
        selector = subKey;
      } else if (isPlainObject(subKey)) {
        selector = Object.keys(subKey)[0]!;
      } else {
        selector = String(subKey);
      }
      const elements = $(selector).toArray() as Element[];
      for (const element of elements) {
        if (key === "body") {
          $(element).attr(dataAttributeKey, "");
        } else if (key === "title") {
          await addTitle(element, subKey);
        } else if (["ignore", "weight", "index-attrs"].includes(key)) {
          await addAttr(element, key, subKey);
        } else {
          log.warning(`Unhandled '${key}'!`);
          $(element).attr(key, "");
        }
      }
    }
  }

  if (options.transformPage !== undefined) {
    // JS/TS-config hook (TypeScript implementation only): runs after the
    // built-in `index:` preprocessing above, before serialization. The
    // Python implementation has no equivalent (see docs/config.md).
    const ctx: TransformContext = {
      filepath: options.filepath ?? "",
      relativePath: options.relativePath ?? "",
      lang,
      indexName: options.indexName ?? "",
    };
    const result: unknown = await options.transformPage(adaptDocument($), ctx);
    if (result === null) return null;
    if (typeof result === "string") return result;
    if (result !== undefined) {
      throw new Error(
        `transformPage must return void, a string, null or undefined, got ${typeof result}`,
      );
    }
  }

  return $.html();
}

/** Load + preprocess a file, mirroring preprocess_html_file(filepath, config). */
export async function preprocessHtmlFile(
  filepath: string,
  config: IndexConfig,
  options: PreprocessHtmlOptions = {},
): Promise<string | null> {
  const html = readFileSync(filepath, "utf-8");
  const $ = cheerio.load(html, { xml: false });
  log.info(`Procesing ${filepath}, language ${$("html[lang]").attr("lang") ?? DEFAULT_LANG}`);
  return preprocessHtml($, config, { ...options, filepath: options.filepath ?? filepath });
}

/** Parse HTML into a cheerio instance (test/advanced use). */
export function parseHtml(html: string): cheerio.CheerioAPI {
  return cheerio.load(html, { xml: false });
}
