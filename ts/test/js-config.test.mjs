// JS/TS module configs + transformPage hook (TypeScript implementation
// only; the Python implementation intentionally rejects .js/.ts config
// files — see the fence test in tests/test_pagefind_indexer.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigError,
  loadAllConfigs,
  loadAllConfigsAsync,
  loadConfigAsync,
  normalizeIndexes,
  preprocessHtmlFile,
  resolveIndex,
} from "../../dist/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const PAGE_HTML =
  '<!DOCTYPE html><html lang="en"><head><title>T</title></head><body>' +
  '<div class="content-container"><h1 class="post-title">Hello</h1>' +
  "<script>evil()</script><div class=\"cookie-banner\">cookies</div>" +
  "<p>Body text.</p></div></body></html>";

/** @type {Record<string, unknown>} */
const INDEX_CONFIG = { body: [".content-container"] };

/**
 * @param {string} prefix
 * @returns {string}
 */
function mkTmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * @param {string} dir
 * @param {string} filename
 * @param {string} code
 * @returns {string}
 */
function writeConfig(dir, filename, code) {
  const p = join(dir, filename);
  writeFileSync(p, code);
  return p;
}

/**
 * @param {string} dir
 * @param {string} rel
 * @returns {string}
 */
function writePage(dir, rel) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, PAGE_HTML);
  return p;
}

// ---------------------------------------------------------------- loader

test("js config: .mjs default object, transformPage preserved, sync loader refuses", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const p = writeConfig(
      dir,
      "config.mjs",
      "export default {\n" +
        '  name: "blog",\n' +
        '  files: { source: "docs", output: "out" },\n' +
        "  content: { ignore: [] },\n" +
        '  index: { body: [".content-container"] },\n' +
        "  transformPage(doc) { doc.findOne('script')?.remove(); },\n" +
        "};\n",
    );
    assert.equal(loadAllConfigs(p), undefined);
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.name, "blog");
    assert.equal(typeof entries[0]?.transformPage, "function");
    const resolved = resolveIndex(entries[0]);
    assert.equal(typeof resolved.transformPage, "function");
    const first = await loadConfigAsync(p);
    assert.equal(first?.name, "blog");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: .ts with full TS syntax (enum/interface/annotations) loads", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const p = writeConfig(
      dir,
      "config.ts",
      "enum Weight { H1 = 7 }\n" +
        "interface Meta { weight: number }\n" +
        "const meta: Meta = { weight: Weight.H1 };\n" +
        "export default {\n" +
        '  name: "ts-blog",\n' +
        '  files: { source: "docs" },\n' +
        "  content: { ignore: [] as string[] },\n" +
        '  index: { body: [".content-container"] },\n' +
        "  weightSeen: meta.weight,\n" +
        "  transformPage(doc: import('../../dist/index.js').PageDocument) { doc.find('script').forEach((el) => el.remove()); },\n" +
        "};\n",
    );
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    assert.equal(entries[0]?.name, "ts-blog");
    assert.equal(entries[0]?.weightSeen, 7);
    assert.equal(typeof entries[0]?.transformPage, "function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: .cjs module.exports loads", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const p = writeConfig(
      dir,
      "config.cjs",
      'module.exports = { name: "cjs-blog", files: { source: "docs" }, content: { ignore: [] }, index: { body: ["x"] } };\n',
    );
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    assert.equal(entries[0]?.name, "cjs-blog");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: array default export (per-index transforms)", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const p = writeConfig(
      dir,
      "config.mjs",
      "export default [\n" +
        '  { name: "a", files: { source: "s1" }, content: { ignore: [] }, index: { body: ["x"] }, transformPage(doc) { doc.findOne("h1")?.setText("A"); } },\n' +
        '  { name: "b", files: { source: "s2" }, content: { ignore: [] }, index: { body: ["y"] } },\n' +
        "];\n",
    );
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    assert.deepEqual(normalizeIndexes(entries).map((n) => n.name), ["a", "b"]);
    assert.equal(typeof entries[0]?.transformPage, "function");
    assert.equal(entries[1]?.transformPage, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: { indexes: [...] } default export", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const p = writeConfig(
      dir,
      "config.mjs",
      "export default { indexes: [\n" +
        '  { name: "blog", files: { source: "s1" }, content: { ignore: [] }, index: { body: ["x"] } },\n' +
        '  { name: "docs", files: { source: "s2" }, content: { ignore: [] }, index: { body: ["y"] } },\n' +
        "] };\n",
    );
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    assert.deepEqual(normalizeIndexes(entries).map((n) => n.name), ["blog", "docs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: sync + async factory and promise default exports", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const body = 'files: { source: "s" }, content: { ignore: [] }, index: { body: ["x"] }';
    const syncP = writeConfig(dir, "sync.mjs", `export default () => ({ name: "sync", ${body} });\n`);
    const syncEntries = await loadAllConfigsAsync(syncP);
    assert.equal(syncEntries?.[0]?.name, "sync");

    const asyncP = writeConfig(
      dir,
      "async.mjs",
      `export default async (ctx) => ({ name: "async", fromPath: ctx.configPath, ${body} });\n`,
    );
    const asyncEntries = await loadAllConfigsAsync(asyncP);
    assert.equal(asyncEntries?.[0]?.name, "async");
    const fromPath = asyncEntries?.[0]?.fromPath;
    assert.equal(typeof fromPath, "string");
    assert.ok(isAbsolute(/** @type {string} */ (fromPath)));
    assert.ok(/** @type {string} */ (fromPath).endsWith("async.mjs"));

    const promiseP = writeConfig(dir, "promise.mjs", `export default Promise.resolve({ name: "promised", ${body} });\n`);
    const promiseEntries = await loadAllConfigsAsync(promiseP);
    assert.equal(promiseEntries?.[0]?.name, "promised");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: sibling imports resolve relative to the config file", async () => {
  const dir = mkTmp("pf-js-");
  try {
    writeConfig(dir, "helper.ts", 'export const SOURCE: string = "donau";\n');
    const p = writeConfig(
      dir,
      "config.ts",
      'import { SOURCE } from "./helper.ts";\n' +
        'export default { name: "sib", files: { source: SOURCE }, content: { ignore: [] }, index: { body: ["x"] } };\n',
    );
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    assert.equal(entries[0]?.files?.source, "donau");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: missing file and syntax error return undefined (no throw)", async () => {
  const dir = mkTmp("pf-js-");
  try {
    assert.equal(await loadAllConfigsAsync(join(dir, "nope.ts")), undefined);
    assert.equal(await loadConfigAsync(join(dir, "nope.mjs")), undefined);
    const broken = writeConfig(dir, "broken.ts", "export default { files: \n");
    assert.equal(await loadAllConfigsAsync(broken), undefined);
    // Structural problems still throw ConfigError (same as YAML/JSON):
    const badStruct = writeConfig(
      dir,
      "bad.mjs",
      'export default { files: { source: "s" }, indexes: [{ files: { source: "s2" } }] };\n',
    );
    await assert.rejects(
      () => loadAllConfigsAsync(badStruct),
      (e) => e instanceof ConfigError && /mixes/.test(e.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("js config: non-function transformPage rejected by resolveIndex; null means absent", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const p = writeConfig(
      dir,
      "config.mjs",
      'export default { name: "x", files: { source: "s" }, content: { ignore: [] }, index: { body: ["x"] }, transformPage: "nope" };\n',
    );
    const entries = await loadAllConfigsAsync(p);
    assert.ok(entries);
    const badEntry = entries[0];
    assert.ok(badEntry);
    assert.throws(
      () => resolveIndex(badEntry),
      (e) => e instanceof ConfigError && /transformPage.*must be a function/.test(e.message),
    );
    // YAML/JSON may carry `transformPage: null` (absent); JS-authored
    // null lands here too. Cast through unknown: IndexerConfig rightly
    // types the hook as a function, the null case only exists at runtime.
    const nullCfg = /** @type {import("../../dist/index.js").IndexerConfig} */ (
      /** @type {unknown} */ ({
        files: { source: "s" },
        content: { ignore: [] },
        index: { body: ["x"] },
        transformPage: null,
      })
    );
    assert.equal(resolveIndex(nullCfg).transformPage, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ transformPage

test("transformPage: mutations via PageDocument API", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const fp = writePage(dir, "index.html");
    const processed = await preprocessHtmlFile(fp, INDEX_CONFIG, {
      transformPage(doc) {
        doc.find("script").forEach((el) => el.remove());
        doc.findOne(".cookie-banner")?.remove();
        const h1 = doc.findOne("h1.post-title");
        h1?.setAttr("data-pagefind-weight", "7");
        h1?.addClass("boosted");
        doc.findOne("p")?.setText("<b>Body</b> text.");
      },
    });
    assert.ok(processed !== null);
    assert.ok(!processed.includes("evil()"), "script removed");
    assert.ok(!processed.includes("cookie-banner"), "banner removed");
    assert.ok(processed.includes('data-pagefind-weight="7"'));
    assert.ok(processed.includes("boosted"));
    assert.ok(processed.includes("&lt;b&gt;Body&lt;/b&gt;"), "setText escapes markup");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transformPage: PageElement/PageDocument read API + ctx", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const fp = writePage(dir, "index.html");
    /** @type {unknown} */
    let seenCtx = null;
    /** @type {unknown[]} */
    const observed = [];
    const processed = await preprocessHtmlFile(fp, INDEX_CONFIG, {
      relativePath: "index.html",
      indexName: "blog",
      transformPage(doc, ctx) {
        seenCtx = ctx;
        const h1 = doc.findOne("h1.post-title");
        observed.push(h1?.name, h1?.text, h1?.attr("class"), h1?.hasClass("post-title"));
        observed.push(doc.findOne(".does-not-exist"));
        const container = doc.findOne(".content-container");
        observed.push(container?.find("script").length);
        observed.push(container?.html.includes("Body text."));
        observed.push(doc.html().includes("post-title"));
        h1?.removeAttr("class");
        observed.push(h1?.hasAttr("class"));
        doc.findOne("p")?.setHtml("<em>Em</em>");
        observed.push(doc.findOne("p")?.html);
        doc.findOne("p")?.appendHtml(" <span>more</span>");
        observed.push(doc.findOne("p")?.text);
      },
    });
    assert.ok(processed !== null);
    assert.deepEqual(observed, [
      "h1",
      "Hello",
      "post-title",
      true,
      undefined,
      1,
      true,
      true,
      false,
      "<em>Em</em>",
      "Em more",
    ]);
    const ctx = /** @type {{filepath: string, relativePath: string, lang: string, indexName: string}} */ (seenCtx);
    assert.equal(ctx.filepath, fp);
    assert.equal(ctx.relativePath, "index.html");
    assert.equal(ctx.lang, "en");
    assert.equal(ctx.indexName, "blog");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transformPage: string return is verbatim; null skips; bad return/throw reject", async () => {
  const dir = mkTmp("pf-js-");
  try {
    const fp = writePage(dir, "index.html");
    const replaced = await preprocessHtmlFile(fp, INDEX_CONFIG, {
      transformPage() {
        return "<html>replaced</html>";
      },
    });
    assert.equal(replaced, "<html>replaced</html>");

    const skipped = await preprocessHtmlFile(fp, INDEX_CONFIG, {
      transformPage() {
        return null;
      },
    });
    assert.equal(skipped, null);

    const badReturn = /** @type {import("../../dist/index.js").TransformPageFunction} */ (
      /** @type {unknown} */ (() => 42)
    );
    await assert.rejects(
      () => preprocessHtmlFile(fp, INDEX_CONFIG, { transformPage: badReturn }),
      /transformPage must return/,
    );

    await assert.rejects(
      () =>
        preprocessHtmlFile(fp, INDEX_CONFIG, {
          transformPage() {
            throw new Error("boom");
          },
        }),
      /boom/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------- e2e

/**
 * @returns {string | null}
 */
function binaryAvailable() {
  if (process.env.PAGEFIND_BINARY_PATH && existsSync(process.env.PAGEFIND_BINARY_PATH)) {
    return process.env.PAGEFIND_BINARY_PATH;
  }
  const cand = "/opt/homebrew/anaconda3/lib/python3.14/site-packages/pagefind_bin_extended/pagefind_extended";
  return existsSync(cand) ? cand : null;
}

test("e2e: .ts config via CLI applies transform and skips null pages", { skip: !binaryAvailable() }, () => {
  const dir = mkTmp("pf-js-e2e-");
  try {
    const site = join(dir, "site");
    // Pages must be nested: "**/*.html" does not match root-level files
    // under pathlib PurePath.match semantics (see ts/src/files.ts).
    mkdirSync(join(site, "post"), { recursive: true });
    writeFileSync(join(site, "post", "keep.html"), PAGE_HTML);
    writeFileSync(join(site, "post", "skip.html"), PAGE_HTML);
    const out = join(dir, "out");
    const cfg = writeConfig(
      dir,
      "config.ts",
      "export default {\n" +
        `  files: { source: ${JSON.stringify(site)}, output: ${JSON.stringify(out)}, include: ["**/*.html"] },\n` +
        "  content: { ignore: ['DO_NOT_MATCH'] },\n" +
        '  index: { body: [".content-container"] },\n' +
        "  transformPage(doc, ctx) {\n" +
        '    if (ctx.relativePath.endsWith("skip.html")) return null;\n' +
        '    doc.find("script").forEach((el) => el.remove());\n' +
        "  },\n" +
        "};\n",
    );
    const res = spawnSync("node", [join(ROOT, "dist", "cli-bin.js"), "-c", cfg], {
      cwd: dir,
      encoding: "utf-8",
      env: { ...process.env, PAGEFIND_BINARY_PATH: binaryAvailable() ?? process.env.PAGEFIND_BINARY_PATH },
      timeout: 120000,
    });
    const output = (res.stdout ?? "") + (res.stderr ?? "");
    assert.equal(res.status, 0, output);
    assert.match(output, /Skipping .*skip\.html \(transformPage returned null\)/);
    assert.match(output, /Processed 1 HTML files\./);
    assert.match(output, /Built 1 index\(es\): index-1/);
    assert.equal(existsSync(join(out, "pagefind-entry.json")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
