// JavaScript equivalent of pagefind-index.config.ts.
// TypeScript-implementation only (Python rejects .js/.mjs configs).
// Run with: pagefind-indexer -c examples/pagefind-index.config.mjs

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
  // Custom enrichment plugin, referenced by name in index.meta below.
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
  transformPage(doc, ctx) {
    doc.find("script, .cookie-banner").forEach((el) => el.remove());
    doc.findOne("h1")?.setAttr("data-pagefind-weight", "7");
    if (ctx.relativePath.startsWith("draft/")) return null;
  },
};

export default config;
