// JavaScript equivalent of plugins.config.ts.
// TypeScript-implementation only (Python rejects .js/.mjs configs).
// See docs/plugins.md for the full how-to.
// Run with: pagefind-indexer -c examples/plugins.config.mjs
import { extract } from "pagefind-indexer";

const config = {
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
      const suffix = typeof args === "string" ? args : (args?.suffix ?? "");
      return node.text.toLowerCase() + suffix;
    },
    prefixTitle(node, prefix) {
      return String(prefix ?? "") + node.text;
    },
    async yearOf(node, args) {
      const attr = args?.attribute ?? "datetime";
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
      loudTitle: [{ "h1.post-title": { function: (node) => node.text.toUpperCase() } }],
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
