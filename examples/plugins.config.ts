// TypeScript-implementation-only example: custom enrichment plugins.
// See docs/plugins.md for the full how-to. The Python implementation
// intentionally rejects .ts/.js configs — YAML/JSON configs can only
// call the built-in functions by name.
// Run with: pagefind-indexer -c examples/plugins.config.ts
import type { IndexerConfig } from "pagefind-indexer";
import { extract } from "pagefind-indexer";

const config: IndexerConfig = {
  name: "blog",
  files: {
    source: "docs",
    output: "docs/index",
    include: ["**/*.htm", "**/*.html"],
    exclude: ["search/**", "404.html"],
  },
  content: {
    ignore: ['<meta http-equiv="refresh" content="0; url='],
  },
  // Per-index plugin registry: referenced by name from `index:` below.
  // Dict `args` arrive as one options object; array `args` spread.
  functions: {
    slugify(node, args) {
      const suffix =
        typeof args === "string"
          ? args
          : ((args as { suffix?: string } | undefined)?.suffix ?? "");
      return node.text.toLowerCase() + suffix;
    },
    prefixTitle(node, prefix) {
      return String(prefix ?? "") + node.text;
    },
    // Plugins may be async (e.g. fetch external data here, with your
    // own cache). Expected failures should return "" — throwing only
    // logs an error and skips the field.
    async yearOf(node, args) {
      const attr = (args as { attribute?: string } | undefined)?.attribute ?? "datetime";
      const raw = node.getAttr(attr);
      const text = Array.isArray(raw) ? raw.join(" ") : (raw ?? "");
      const match = /^(\d{4})/.exec(text);
      await Promise.resolve(); // stand-in for an async lookup
      return match?.[1] ?? "";
    },
  },
  index: {
    body: [".content-container"],
    ignore: ["header.header", { "footer.footer": "all" }, { script: "all" }],
    meta: {
      headline: [{ "h1.post-title": { function: "slugify", args: { suffix: "!" } } }],
      kicker: [{ "h1.post-title": { function: "prefixTitle", args: ["★ "] } }],
      year: [{ ".date time": { function: "yearOf", args: { attribute: "datetime" } } }],
      // Inline function value (one-off, no registry entry needed):
      loudTitle: [{ "h1.post-title": { function: (node) => node.text.toUpperCase() } }],
      // Built-ins by name keep working alongside plugins:
      section: [
        {
          "h1.post-title": {
            function: "extract",
            args: { attribute: "class", pattern: "s/.*section-(.[^ ]*).*/$1/g" },
          },
        },
      ],
    },
    title: [{ "h1.post-title": { function: (node) => node.text } }],
  },
  // Direct imports on PageElement handles (it satisfies EnrichmentNode):
  transformPage(doc, ctx) {
    doc.find("script, .cookie-banner").forEach((el) => el.remove());
    const h1 = doc.findOne("h1.post-title");
    if (h1) {
      const section = extract(h1, "class", "s/.*section-(.[^ ]*).*/$1/g");
      if (section) h1.setAttr("data-section", section);
      const selector = h1.generateCssSelector();
      if (selector) h1.setAttr("data-generated-selector", selector);
    }
    if (ctx.relativePath.startsWith("draft/")) return null;
  },
};

export default config;
