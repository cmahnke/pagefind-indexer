# Writing Enrichment Plugins for JS/TS Configs

> **TypeScript implementation only.** Custom enrichment plugins require a
> JavaScript/TypeScript config file (`.js`/`.mjs`/`.cjs`/`.ts`/`.mts`/`.cts`)
> passed with `-c/--config` to the Node/TypeScript indexer. The Python
> implementation intentionally rejects those extensions — YAML/JSON configs
> in both implementations can only call the [built-in enrichment
> functions](./config.md#built-in-enrichment-functions) by name. See
> [JavaScript/TypeScript Configuration](./config.md#javascripttypescript-configuration-typescript-implementation-only)
> for module shapes and the `transformPage` hook reference.

> **Security:** a JS/TS config is executed as code. Only load configs (and
> helper modules they import) you trust.

Runnable companion files: [`examples/plugins.config.ts`](../examples/plugins.config.ts)
and [`examples/plugins.config.mjs`](../examples/plugins.config.mjs) — everything
below mirrors them.

---

## 1. How enrichment calls work

For every element matching a selector definition in the `index:` section,
the indexer:

1. wraps the element in a read-only **node** (`text`, `name`, `hasAttr()`,
   `getAttr()` — see §4),
2. calls the configured function with that node (and your `args:`),
3. uses the returned string as a `data-pagefind-*` attribute value
   (meta/filter/sort/title/weight/… depending on the section).

Your plugin only ever *computes a string* (or `null`). To mutate the DOM
itself (remove nodes, rewrite markup, skip whole pages), use
[`transformPage`](./config.md#the-transformpage-hook) instead — declarative
plugins cannot mutate.

### The three ways to plug in a function

| Mechanism | Use it for | Scope |
| :--- | :--- | :--- |
| `functions: { name: fn }` registry | Reusable named plugins, shadowing a built-in | per-index entry |
| Inline `function: fn` | One-off values next to their selector | that selector definition only |
| Direct import in `transformPage` | Whole-page logic, imported built-ins (`extract`, `variants`, …) on `PageElement`s | per-index entry (`transformPage` itself) |

You can mix all three in one config, and built-ins by name keep working
alongside them.

---

## 2. Hello, plugin

Tiny site (`site/index.html`):

```html
<!DOCTYPE html><html lang="en"><body>
<div class="content-container">
  <h1 class="post-title">Hello World</h1>
  <p>Body text.</p>
</div></body></html>
```

Minimal `plugins.config.mjs`:

```js
export default {
  files: { source: "site", include: ["**/*.html"] },
  content: { ignore: [] },
  functions: {
    slugify(node, args) {
      const suffix = typeof args === "string" ? args : (args?.suffix ?? "");
      return node.text.toLowerCase() + suffix;
    },
  },
  index: {
    body: [".content-container"],
    meta: {
      headline: [{ "h1.post-title": { function: "slugify", args: { suffix: "!" } } }],
    },
  },
};
```

Run it (plus a Pagefind binary on `PATH`, see the README):

```
pagefind-indexer -c plugins.config.mjs
```

For element `h1.post-title` the indexer calls `slugify(node, { suffix: "!" })`
and stores the result as `data-pagefind-meta-headline="hello world!"`, referenced
from the element’s `data-pagefind-meta` attribute. That is the whole contract —
everything else is ergonomics.

---

## 3. Registering plugins

### 3.1 Per-index registry (`functions:`)

```js
functions: {
  slugify(node, args) { /* … */ },
},
index: {
  meta: {
    headline: [{ "h1.post-title": { function: "slugify", args: { suffix: "!" } } }],
  },
},
```

- The registry lives on the index entry, next to `files:`/`content:`/`index:`.
  With multiple indexes, each entry has its **own** registry (no inheritance —
  share code by importing a helper module and spreading it into each entry,
  see §7).
- A registry entry **shadows a built-in of the same name for that index only**
  (`functions: { extract: (…) => … }` replaces `extract` there, nowhere else).
- Validation at resolve time: `functions:` must be a mapping of functions,
  otherwise the run aborts with a `ConfigError`
  (`'functions.<name>' must be a function …`). `functions: null` means absent.

### 3.2 Inline function values

```js
index: {
  meta: {
    loud: [{ "h1.post-title": { function: (node) => node.text.toUpperCase() } }],
  },
}
```

Best for one-offs that are clearest right at the selector. Same calling
convention as the registry (§5).

### 3.3 Direct imports in `transformPage`

`PageElement` handles (from `doc.find…` inside `transformPage`) satisfy the
enrichment-node type, so exported built-ins accept them directly:

```js
import { extract, variants } from "pagefind-indexer";

export default {
  // …
  async transformPage(doc) {
    const el = doc.findOne("a[data-wikidata-entity]");
    if (el) {
      const section = extract(el, "class", "s/.*section-(.[^ ]*).*/$1/g");
      el.setAttr("data-section", section);
      el.setAttr("data-pagefind-meta-variants", await variants(el));
      el.setAttr("data-pagefind-meta-selector", el.generateCssSelector() ?? "");
    }
  },
};
```

Notes:

- The `pagefind-indexer` package must be installed where the config runs
  (normally: the same installation as the CLI itself).
- Direct imports are the right tool for whole-page logic. For a single
  computed field, declarative registration (§3.1/§3.2) is less code.
- The exported standalone `generateCssSelector($, element)` is an advanced
  low-level API (needs a cheerio instance); in `transformPage` always use
  `el.generateCssSelector()`.
- Do **not** register plugins by mutating the exported
  `enrichmentFunctions` object from your config. It is a process-global
  registry (all indexes, implicit) and only works if your import shares the
  CLI’s module instance. The per-index `functions:` registry is the
  supported mechanism.

---

## 4. The plugin signature

```js
(node, ...args) => string | null | undefined | Promise<string | null | undefined>
```

`node` is a read-only view of the matched element:

| Member | Meaning |
| :--- | :--- |
| `node.text` | text content incl. descendants (BeautifulSoup `node.text`) |
| `node.name` | lower-cased tag name, e.g. `"h1"` |
| `node.hasAttr(name)` | attribute present? |
| `node.getAttr(name)` | attribute value; `class` is **split into tokens** (`string[]`), other attributes are strings, missing → `undefined` |

Return-value semantics depend on where the definition sits:

| Context | `null`/`undefined` | `""` (empty string) |
| :--- | :--- | :--- |
| `meta`/`sort`/`default-meta` | field skipped entirely | empty field attribute is set (`data-pagefind-meta-<field>=""`) |
| `filter` | field skipped | field skipped |
| `title` | existing `data-pagefind-title` kept | existing kept |
| `weight`/`ignore`/`index-attrs` | attribute set to `""` | attribute set to `""` |

Non-string results are coerced with `String(...)` when written. Throwing (or
rejecting) logs `Error calling enrichment function '<name>' …` for that
element/field and continues with `null` semantics above — one bad element
never aborts the build. For *expected* failures (missing attribute, HTTP
404) prefer returning `""`/`null` quietly (see §6).

In `transformPage`, `PageElement` additionally offers mutators (`setAttr`,
`remove`, `setText`, … — full list in the
[Configuration Guide](./config.md#the-transformpage-hook)). Its `attr(name)`
returns the **raw** attribute value (no class splitting) — `getAttr()` keeps
the enrichment semantics above.

---

## 5. Arguments (`args:`) and built-ins

Custom and inline functions receive `args:` like this:

| `args:` shape | Plugin receives |
| :--- | :--- |
| dict | `(node, argsObject)` — a single options object |
| list | `(node, ...items)` — spread positionally |
| scalar string | `(node, "…")` |
| absent | `(node)` |

Two quirks worth knowing:

- **String expansion:** in `meta`/`filter`/`sort`/`title` definitions, dict
  and list `args` values must be **strings** — `{lang}` placeholders are
  expanded first, and non-string values fail the call (logged, field
  skipped). In `weight`/`ignore`/`index-attrs` definitions no expansion
  happens and any JSON values pass through. So `{lang}` only works in the
  first group; compute language-dependent values in `transformPage` for the
  second.
- **Built-ins by name are bound positionally** (mirroring their Python
  signatures), *not* with the options-object convention:

  | Built-in | Positional parameters (defaults) |
  | :--- | :--- |
  | `extract` | `attribute=null`, `pattern=null`, `ignore_unchanged=false` |
  | `type`, `variants` | `attribute="data-wikidata-entity"`, `lang="en"` |
  | `gnd_type`, `gnd_variants` | `attribute="data-gnd-entity"`, `lang="de"` |
  | `generate_css_selector` | — |

  To reuse a built-in from a custom function, wrap it:

  ```js
  import { extract } from "pagefind-indexer";

  functions: {
    sectionOf(node, args) {
      return extract(node, args?.attribute ?? null, args?.pattern ?? null);
    },
  }
  ```

---

## 6. Async and external-data plugins

Plugins may be `async`; the indexer awaits each call (elements are processed
sequentially, so calls don’t overlap). For external APIs keep your own
per-run cache in module scope — the config module is loaded once per CLI run:

```js
const cache = new Map();

async function lookupLabel(node) {
  const id = node.getAttr("data-my-id");
  if (!id || Array.isArray(id)) return "";
  if (cache.has(id)) return cache.get(id);
  try {
    const res = await fetch(`https://example.org/labels/${encodeURIComponent(id)}`);
    if (!res.ok) return "";
    const label = (await res.json())?.label ?? "";
    cache.set(id, label);
    return label;
  } catch {
    return ""; // expected failures: empty result, not a thrown error
  }
}

export default {
  functions: { label: lookupLabel },
  // …
};
```

Mind the API’s rate limits: preprocessing is sequential, but a page with
many matching elements still issues one request per uncached id.

---

## 7. Reuse across indexes

Extract shared plugins into a helper module and import it — relative imports
resolve relative to the config file:

```ts
// shared.ts
import type { EnrichmentFunction } from "pagefind-indexer";

export const slugify: EnrichmentFunction = (node, args) => {
  const suffix = typeof args === "string" ? args : (args as { suffix?: string } | undefined)?.suffix ?? "";
  return node.text.toLowerCase() + suffix;
};
```

```ts
// pagefind-index.config.ts
import { slugify } from "./shared.ts";

export default [
  { name: "en", /* … */ functions: { slugify } },
  { name: "de", /* … */ functions: { slugify } },
];
```

Because all indexes build in one process, module-level state in helpers
(caches) is shared across indexes of a run — usually desired, occasionally
surprising if you shadow a built-in in only one index (§3.1).

### TypeScript typing

With an `IndexerConfig` annotation, registry entries are contextually typed
as `EnrichmentFunction = (node, ...args: unknown[]) => …`. Narrow `args`
explicitly:

```ts
import type { EnrichmentFunction, IndexerConfig } from "pagefind-indexer";

const slugify: EnrichmentFunction = (node, args) => {
  const a = args as { suffix?: string } | undefined;
  return node.text.toLowerCase() + (a?.suffix ?? "");
};

const config: IndexerConfig = { /* … */ functions: { slugify } };
export default config;
```

In plain `.mjs` configs the same ideas work with JSDoc:
`/** @type {import("pagefind-indexer").EnrichmentFunction} */`.

---

## 8. Testing and debugging

**Quick CLI check** on a tiny site (above), with debug logging:

```
pagefind-indexer -c plugins.config.mjs -d
```

Plugin errors surface as `Error calling enrichment function '<name>' for
field '<field>' on element '<tag>': …` and the field is skipped — the build
still succeeds, so always eyeball the log on a small fixture first.
Temporary `console.log` inside a plugin works too (output goes to stdout).

**Programmatic check** — print the preprocessed HTML and grep the
`data-pagefind-*` attributes before involving the Pagefind binary:

```js
// check.mjs
import { loadAllConfigsAsync, resolveIndex, preprocessHtmlFile } from "pagefind-indexer";

const [entry] = await loadAllConfigsAsync("./plugins.config.mjs");
const resolved = resolveIndex(entry);
const html = await preprocessHtmlFile("site/index.html", resolved.indexConfig, {
  functions: resolved.functions,
  transformPage: resolved.transformPage,
  relativePath: "index.html",
  indexName: entry.name ?? "index-1",
});
console.log(html); // null means transformPage skipped this page
```

**Unit-test a plugin function directly** with a fake node:

```js
import { test } from "node:test";
import assert from "node:assert/strict";

const config = (await import("./plugins.config.mjs")).default;
const slugify = config.functions.slugify;

const node = { text: "Hello", name: "h1", hasAttr: () => false, getAttr: () => undefined };
test("slugify", () => {
  assert.equal(slugify(node, { suffix: "!" }), "hello!");
});
```

---

## 9. Troubleshooting

| Symptom | Likely cause |
| :--- | :--- |
| `name '<x>' is not defined` in the log | `function: "<x>"` matches neither a built-in nor this index’s `functions:` registry (typos; registry is per-index — check you registered it on *this* entry). Mutating the exported `enrichmentFunctions` is unsupported (§3.3). |
| `'functions.<x>' must be a function` | Registry value isn’t a function (e.g. a string from YAML-style copy-paste). JS/TS configs only. |
| `'functions:' section must be a mapping` | `functions:` is a list/string/etc. Use an object map. |
| Plugin receives a string/array where you expected an options object | Convention follows the `args:` shape (§5 table). Check with `typeof args`. |
| Built-in wrapper returns garbage/empty | Built-ins called *by name* are bound positionally; a wrapper must forward positionally (`extract(node, args.attribute, args.pattern)`), not pass the object through (§5). |
| `{lang}` appears literally in output | `{lang}` only expands in meta/filter/sort/title definitions with string args; it is literal in weight/ignore/index-attrs (§5). |
| Call logged as failed with `'…' object has no attribute 'format'` | Non-string value in dict/list `args` of a meta/filter/sort/title definition — expansion requires strings (§5). |
| Plugin never runs | Selector doesn’t match, definition shape isn’t Format C (`{ selector: { function: …, args: … } }`), or a preceding `data-pagefind-<attr>-<field>` attribute already exists on the element (meta/filter skip duplicates with a warning). |
| Direct import in `transformPage` returns wrong type/undefined | You called `el.attr("class")` (raw string) where enrichment semantics (`el.getAttr("class")` → tokens) were expected, or vice versa (§4). |
| `await` missing → empty values | Imported built-ins (`variants`, `typeFn`, …) and async plugins return promises; `await` them in `transformPage`. Declarative calls are awaited for you. |
| Config rejected outright | You’re running the Python implementation, or the file extension isn’t recognized. JS/TS configs are TypeScript-implementation only. |
| Shadowed built-in surprises sibling index | Registry shadowing is per-index by design; verify the *other* entry has its own `functions:` (or none) — §7. |

---

## 10. Before you run for real

1. Load the config once through the tiny-site check (§8) and read the log.
2. Confirm every `function: "<name>"` resolves (builtin or this index’s
   registry) and every dict-`args` value in meta/filter/sort/title is a string.
3. Keep external-call plugins cached and failure-quiet (`""` on error).
4. Remember: YAML/JSON copies of the same config keep working with built-ins
   by name — plugins need the JS/TS file with the TypeScript implementation.
