# Pagefind Indexer: Configuration Guide

This document provides a comprehensive guide to configuring the **Pagefind Indexer**. This tool scans a directory of HTML files, enriches them with metadata (via CSS selectors and Python functions like Wikidata queries), and builds a search index using Pagefind.

The configuration file can be written in **YAML** or **JSON**. The examples below use YAML. The **TypeScript implementation additionally accepts JavaScript/TypeScript module configs** (`.js`/`.mjs`/`.cjs`/`.ts`/`.mts`/`.cts`), which can inject per-page transformation logic — see [JavaScript/TypeScript Configuration](#javascripttypescript-configuration-typescript-implementation-only). The Python implementation rejects those extensions; YAML/JSON configs work identically in both implementations.

A single config file can define **one** index (the historical shape, still fully supported) or **multiple named indexes** in one run — via multi-document YAML (`---` separated) or a top-level `indexes:` list (YAML and JSON). See [Multiple Indexes](#multiple-indexes-optional).

---

## Top-Level Structure

A single-index config consists of four main sections:

| Section | Description |
| :--- | :--- |
| `name` | (Optional) Index name for multi-index files / `--index` selection. Defaults to `index-1`, `index-2`, … |
| `files` | Defines source directories, output paths, and file inclusion/exclusion patterns. |
| `content` | Defines rules to exclude files based on their raw text content (e.g., redirect pages). |
| `index` | The core mapping of CSS selectors to Pagefind attributes (`meta`, `filter`, `weight`, etc.) and enrichment functions. |
| `pagefind` | (Optional) Pagefind service options passed through to the Pagefind binary (e.g. `max_fragments`, `keep_index_url`). See [The `pagefind` Section](#the-pagefind-section-optional). |

---

## The `files` Section

Controls which files are processed and where the resulting index is saved.

```yaml
files:
  source: docs                   # Directory containing HTML files
  output: docs/index             # Output directory for the Pagefind index
  include:                       # Glob patterns for files to process
    - '**/*.htm'
    - '**/*.html'
  exclude:                       # Glob patterns for files/directories to ignore
    - 'tags/**'
    - 'search/**'
    - '404.html'
```

*   **`source`**: (String) The root directory to scan. Can also be passed via the `--source` CLI argument (CLI wins over config).
*   **`output`**: (String) Where the `pagefind` index files will be written. Defaults to `<source>/pagefind`. Can also be passed via `-o/--output` (CLI wins over config). Relative paths are resolved against the current working directory.
*   **`include`**: (List of Strings) Glob patterns for files to include. Defaults to `["**/*.htm", "**/*.html"]`.
*   **`exclude`**: (List of Strings) Glob patterns for paths to exclude from indexing.

## The `content` Section

Allows you to skip files based on their raw HTML content using Regular Expressions. This is useful for skipping redirect pages or placeholder files.

```yaml
content:
  ignore:
    - "<meta http-equiv=\"refresh\" content=\"0; url="
```

*   **`ignore`**: (List of Strings) Regex patterns. If *any* pattern matches the file's raw content, the file is excluded from the index.

## The `index` Section

This is the core of the configuration. It maps CSS selectors to Pagefind data attributes (`data-pagefind-*`).

### Basic Pagefind Attributes

These keys configure how Pagefind weights and structures the document body.

| Key | Pagefind Attribute | Syntax | Description |
| :--- | :--- | :--- | :--- |
| `body` | `data-pagefind-body` | List of Strings | Defines the main content area. Only text inside these selectors is indexed. |
| `ignore` | `data-pagefind-ignore` | List of Strings/Dicts | Elements to exclude from indexing. Use `"all"` to ignore the element and its children. |
| `weight` | `data-pagefind-weight` | List of Dicts | Assigns a numerical weight to elements (e.g., Headings). |
| `index-attrs`| `data-pagefind-index-attrs`| List of Dicts | Tells Pagefind to index specific HTML attributes alongside text. |
| `title` | `data-pagefind-title` | List of Strings/Dicts | Explicit sub-result titles (Pagefind 1.6.0). The attribute value becomes the sub-result title; the element's `id` becomes the URL fragment. See below. |

**Example:**
```yaml
index:
  body:
    - .content-container
  ignore:
    - header.header
    - footer.footer: all    # Ignores footer and all children
    - script: all
  weight:
    - "h1": 7.0
    - "h2": 6.0
  index-attrs:
    - a: "[data-wikidata-entity]" # Indexes the value of this attribute
```

### Metadata, Filters, and Sorting

These keys define fields that can be used for filtering, sorting, and displaying metadata in search results.

**Structure:**
The value must be a **dictionary** where the keys are your custom field names (e.g., `author`, `date`, `tag`), and the values are lists of **Selector Definitions**.

```yaml
index:
  meta:
    author: 'meta[name="author"]'
  filter:
    tag:
      - ".meta .tags a":
          function: extract
          args: { pattern: "s/#(.*)/$1/g" }
  sort:
    date:
      - ".date time": "[datetime]"
```

### Explicit Sub-Result Titles

Pagefind splits a page into multiple search results at headings with an
`id`. In Pagefind 1.6.0 any element with both an `id` and a
`data-pagefind-title` attribute also defines a sub-result, using the
attribute value as its title. The `title` key generates that attribute
from selectors, using the same selector-definition forms as `meta`/`filter`:

```yaml
index:
  title:
    - section                                  # plain string: element text
    - "div.chapter": "[data-title]"            # dict: attribute value
    - "div.chapter-alt":
        function: extract
        args:
          attribute: "id"
          pattern: "s/chapter-(.*)/$1/g"       # dict function: computed value
```

* Elements without an `id` still get the attribute (Pagefind only uses it
  as a sub-result anchor when an `id` is present).
* A config value overwrites a hand-authored `data-pagefind-title` on the
  same element, except that empty/`null` function results are skipped.
* Headings with `id` attributes need no configuration — Pagefind anchors
  on them automatically. Hand-authored `data-pagefind-title` attributes
  in source HTML pass through untouched when this key is absent.

---

## The `pagefind` Section (Optional)

Pagefind service options forwarded to the Pagefind binary (the
`pagefind.index.IndexConfig` / `--max-fragments` etc. set). The section is
optional; when absent the indexer behaves exactly as before. Unknown keys
are warned about and ignored.

```yaml
pagefind:
  max_fragments: 1000        # Bundle fragments per language (hosting file limits)
  keep_index_url: true       # Keep /index.html suffix in result URLs
  root_selector: ".content-container"
  exclude_selectors: ["#nav", ".cookie-banner"]
  force_language: en
  include_characters: "<>"
  verbose: false
  write_playground: false
  logfile: null
```

* **`max_fragments`** (Integer): maximum fragment files per language;
  extra fragments are bundled into shared files.
* **`keep_index_url`** (Boolean, default `false`): by default result URLs
  strip a trailing `index.html` (`/post/`). With `true`, URLs keep the
  suffix (`/post/index.html`) and the indexer's own stripping is disabled.
* **`output_path`** is *not* accepted here — use `files.output` (or `-o`). (Internally the indexer passes the resolved `files.output`/`-o` value to the Pagefind service as its output path; that is not a user setting.)

---

## Multiple Indexes (Optional)

One config file can build several Pagefind indexes in a single run, each with its own `files.source` and **its own output directory** (`files.output`, defaulting to that index's `<source>/pagefind`). Indexes run sequentially in config order. If one index fails, the remaining indexes still run, a summary is printed, and the process exits non-zero.

Two equivalent forms (existing single-index files keep working unchanged):

**Multi-document YAML** — each `---`-separated document is one full index config:

```yaml
name: blog
files: { source: docs-en, output: docs-en/pagefind }
content: { ignore: ["DO_NOT_MATCH"] }
index: { body: [.content-container] }
---
name: docs
files: { source: docs-de }          # output defaults to docs-de/pagefind
content: { ignore: ["DO_NOT_MATCH"] }
index: { body: [.content-container] }
```

**`indexes:` list** — single document; also the form for JSON configs:

```yaml
indexes:
  - name: blog
    files: { source: docs-en, output: docs-en/pagefind }
    content: { ignore: ["DO_NOT_MATCH"] }
    index: { body: [.content-container] }
  - name: docs
    files: { source: docs-de }
    content: { ignore: ["DO_NOT_MATCH"] }
    index: { body: [.content-container] }
```

Rules:

* Each entry is a **complete standalone config** (`files`/`content`/`index`, optional `pagefind`/`url_handling`). There is **no inheritance** of top-level defaults into entries, and a document must not mix `indexes:` with top-level `files:`.
* `name:` is optional; unnamed indexes default to `index-1`, `index-2`, … in config order. Duplicate names are a hard error before anything is built.
* Empty YAML documents are skipped. Relative `source`/`output` paths resolve against the current working directory, as always.
* Select a subset with the repeatable `--index NAME` flag (`--index blog`); without it, all indexes are built. `-o`/`-s` apply to the first selected index only (with a warning) — use per-index `files.output` for distinct output directories.
* Two indexes sharing an output directory are allowed (the later build overwrites) but logged as a warning.

---

## JavaScript/TypeScript Configuration (TypeScript Implementation Only)

> **TypeScript implementation only.** Passing a `.js`/`.ts` (etc.) file via `-c` works with the Node/TypeScript indexer; the Python indexer rejects these extensions with `must be JSON or YAML`. This is a deliberate, documented divergence (see `AGENTS.md`). YAML/JSON configs — including everything above — behave identically in both implementations.

With the TypeScript implementation you may pass a JavaScript or TypeScript module as `-c/--config` instead of YAML/JSON. TypeScript configs are transpiled at load time (full TS syntax is supported), and relative imports inside the config resolve relative to the config file, not the working directory.

> **Security:** loading a JS/TS config executes arbitrary code. Only load configs you trust — the same trust level as running any local script.

### Module shape

The module's **default export** may be:

* a single config object (same shape as a YAML document),
* a list of config objects (one per index, in order),
* an `{ indexes: [...] }` object,
* a Promise of any of the above, or a (sync or `async`) factory function returning any of the above. A factory receives `{ configPath }` (absolute path of the config module).

CommonJS (`module.exports = …`) is also accepted. The same multi-index rules as YAML/JSON apply (`name`, duplicate-name rejection, `indexes:`/`files:` mixing rejection, `--index` selection, …).

```ts
// pagefind-index.config.ts
import type { IndexerConfig } from "pagefind-indexer";

const config: IndexerConfig = {
  name: "blog",
  files: { source: "docs", output: "docs/pagefind" },
  content: { ignore: ["DO_NOT_MATCH"] },
  index: { body: [".content-container"] },
  transformPage(doc, ctx) {
    // runs per page, after the built-in `index:` preprocessing
    doc.find("script, .cookie-banner").forEach((el) => el.remove());
  },
};

export default config;
```

### The `transformPage` hook

Each per-index config object may carry a **`transformPage(doc, ctx)`** function. It is *per-index* (put it inside the entry it should apply to; there is no global hook and no inheritance between entries). YAML/JSON configs cannot define it; a non-function value is a config error.

* **`doc`** is a small, parser-independent document API (`PageDocument`/`PageElement` in `pagefind-indexer` types — you do **not** need cheerio/jQuery to use it):
  * Document: `find(selector)`, `findOne(selector)`, `html()` (serialize the whole document).
  * Element: `name`, `text`, `html` (getters); `setHtml()`, `setText()` (escaped), `appendHtml()`; `attr()`/`setAttr()`/`removeAttr()`/`hasAttr()`; `hasClass()`/`addClass()`/`removeClass()`; `remove()`; scoped `find()`/`findOne()` (descendants only).
  * Handles are live views: mutations are visible to later `find()`/`html()` calls. An invalid CSS selector throws, handled like any other per-file error (the file is skipped, the build continues).
* **`ctx`** is `{ filepath, relativePath, lang, indexName }` for the page being processed.

Return value:

| Return | Effect |
| :--- | :--- |
| `undefined` (default) | Index the (possibly mutated) document as-is. |
| `string` | Use it verbatim as the page HTML (document mutations are ignored — mutate *or* return). |
| `null` | Skip this page entirely (not added to the index). |
| throw / reject | Skip only this file; logged as a preprocessing error, other pages still build. |

The hook may be `async`. It runs **after** the built-in `index:` preprocessing (so `data-pagefind-*` attributes are already set and can be adjusted or overridden) and **before** the page is added to the Pagefind index (so transform output is also what redirect-URL detection sees under `url_handling: redirect`).

```ts
export default {
  // … files/content/index as usual …
  async transformPage(doc, ctx) {
    if (ctx.relativePath.startsWith("search/")) return null; // skip
    const h1 = doc.findOne("h1");
    h1?.setAttr("data-pagefind-weight", "7");
    // …mutate doc, or return a replacement string, or return nothing…
  },
};
```

A load-time error in the JS/TS module (syntax error, exception in a factory, missing file) aborts the run before anything is built, with the same `not found` / `Error parsing configuration file …` messages as YAML/JSON load failures; structural errors (e.g. duplicate index names) fail exactly as they do for YAML/JSON.

---

## Selector Syntax Reference

When defining how to extract data for `meta`, `filter`, `sort`, `weight`, etc., you can use three different formats:

### Simple String (Text Extraction)
Matches the CSS selector and extracts the **text content** of the element.
```yaml
author: 'meta[name="author"]'
# Note: For meta tags, you usually want the 'content' attribute, see format B.
```

### Dictionary (Attribute Extraction)
Matches the CSS selector (key) and extracts a specific **HTML attribute** (value in brackets).
```yaml
date:
  - ".date time": "[datetime]"   # Extracts datetime="2023-01-01"
image:
  - "figure img": "[src]"        # Extracts src="/image.jpg"
```

### Dictionary (Function Execution)
Matches the CSS selector (key) and passes the DOM node to a **Python function** to generate a complex value.
```yaml
variants:
  - "a[data-wikidata-entity]":
      function: variants
      args:
        lang: "{lang}"
```
*(See Section 6 for available functions and arguments).*

---

## Built-in Enrichment Functions

You can call these Python functions within your Selector Definitions (Format C) to dynamically enrich your index.

### `extract`
Extracts text or an attribute and optionally applies a regex replacement.
*   **`attribute`**: (Optional) HTML attribute to extract. Defaults to text content.
*   **`pattern`**: (Optional) A `sed`-style regex replacement pattern (e.g., `"s/search/replace/g"`).
*   **`ignore_unchanged`**: (Optional, Boolean) If `true` and the regex pattern doesn't match/replace anything, returns an empty string. Highly recommended for `filter` fields to prevent empty filter options.

```yaml
section:
  - body:
      function: extract
      args:
        attribute: "class"
        pattern: "s/.*section-(.[^ ]*).*/$1/g"
        ignore_unchanged: true
```

### `type` (Wikidata)
Queries Wikidata to find the broad "base type" category of an entity (e.g., "Human", "Organization", "Book", "City").
*   **`attribute`**: (Optional) The HTML attribute containing the Wikidata QID. Defaults to `data-wikidata-entity`.
*   **`lang`**: (Optional) Language code for the label. Defaults to `en`.

### `variants` (Wikidata)
Queries Wikidata to get alternative labels (aliases/synonyms) for an entity QID. This drastically improves search recall.
*   **`attribute`**: (Optional) HTML attribute containing the QID. Defaults to `data-wikidata-entity`.
*   **`lang`**: (Optional) Language code for the labels. Defaults to `en`.

### `generate_css_selector`
Generates a unique, highly specific CSS selector string for the matched DOM node. Useful if you want to map search results back to specific UI components.
*   *No arguments required.*

## Context Variables

Function arguments support string interpolation using the context of the current HTML file.

*   **`{lang}`**: Automatically extracts the `lang` attribute from the `<html lang="...">` tag. If missing, it defaults to `de` (as defined in the script's `DEFAULT_LANG`).

```yaml
args:
  lang: "{lang}" # Dynamically passes "en", "fr", "de" etc. to the Wikidata functions
```

## Complete Example Configuration

```yaml
files:
  output: docs/index
  source: docs
  include:
    - '**/*.htm'
    - '**/*.html'
  exclude:
    - 'tags/**'
    - 'search/**'
    - '404.html'
    - 'post/**/article.html'

content:
  ignore:
    - "<meta http-equiv=\"refresh\" content=\"0; url="

index:
  # 1. Body & Ignoring
  body:
    - .content-container
  ignore:
    - header.header
    - footer.footer: all
    - script: all
    - "div.menu": all

  # 2. Weighting
  weight:
    - "h1": 7.0
    - "h2": 6.0
    - "h3": 5.0
    - "a[data-wikidata-entity]": 5.0 # Boost Wikidata entities

  # 3. Metadata Extraction
  meta:
    author: 'meta[name="author"]'
    title:
      - h1.post-title
      - ".section-head h1.section-head-title"
    date:
      - ".date time": "[datetime]"
    image:
      - ".gallery .gallery-image.caption": "[href]"
      - "figure img": "[src]"
    selector:
      - "p, h1, h2":
          function: generate_css_selector

  # 4. Sorting
  sort:
    date:
      - ".date time": "[datetime]"

  # 5. Filtering & Enrichment (Wikidata & Regex)
  filter:
    type:
      - "a[data-wikidata-entity]":
          function: type
          args:
            lang: "{lang}"
    tag:
      - ".meta .tags a":
          function: extract
          args:
            pattern: "s/#(.*)/$1/g"
    section:
      - body:
          function: extract
          args:
            attribute: "class"
            pattern: "s/.*section-(.[^ ]*).*/$1/g"
            ignore_unchanged: true
    variants:
      - "a[data-wikidata-entity]":
          function: variants
          args:
            lang: "{lang}"

  # 6. Attribute Indexing
  index-attrs:
    - a: "[data-wikidata-entity]"
```
