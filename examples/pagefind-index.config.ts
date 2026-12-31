// TypeScript-implementation-only example: same config shape as
// pagefind-index.yaml, plus a per-page transformPage hook.
// The Python implementation intentionally rejects .ts/.js configs —
// use the YAML/JSON examples with Python.
// Run with: pagefind-indexer -c examples/pagefind-index.config.ts
import type { IndexerConfig } from "pagefind-indexer";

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
  // Custom enrichment plugin, referenced by name in index.meta below.
  // Dict `args` would arrive here as a single options object.
  functions: {
    shout(node) {
      return node.text.toUpperCase();
    },
  },
  index: {
    body: [".content-container"],
    ignore: ["header.header", { "footer.footer": "all" }, { script: "all" }],
    weight: [{ h1: 7.0 }, { h2: 6.0 }],
    meta: {
      author: 'meta[name="author"]',
      date: [{ ".date time": "[datetime]" }],
      headline: [{ "h1.post-title": { function: "shout" } }],
    },
  },
  // Runs per page after the built-in index: preprocessing, before the
  // page is added to the index. Return null to skip a page, a string to
  // replace the page HTML, or nothing to keep the mutated document.
  transformPage(doc, ctx) {
    doc.find("script, .cookie-banner").forEach((el) => el.remove());
    doc.findOne("h1")?.setAttr("data-pagefind-weight", "7");
    if (ctx.relativePath.startsWith("draft/")) return null;
  },
};

export default config;
