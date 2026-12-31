// Page-order derivation mirror tests (parity with tests/test_pageorder.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { derivePageOrder, segmentSources } from "../../dist/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures");
const ORDER = join(FIXTURES, "pageorder");

test("derive from TEI combined doc", () => {
  assert.deepEqual(Object.fromEntries(derivePageOrder(join(ORDER, "order-tei.xml"))),
    { page001: 1, page002: 2 });
});

test("derive from manifest JSON", () => {
  assert.deepEqual(Object.fromEntries(derivePageOrder(join(ORDER, "order-manifest.json"))),
    { page001: 1, page002: 2 });
});

test("derive from hOCR order doc", () => {
  assert.deepEqual(Object.fromEntries(derivePageOrder(join(ORDER, "order.hocr"))),
    { page001: 1, page002: 2 });
});

test("unsupported suffix and duplicate stems fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-order-"));
  try {
    const txt = join(dir, "order.txt");
    writeFileSync(txt, "page001\n", "utf-8");
    assert.throws(() => derivePageOrder(txt), /unsupported page order document/);
    const dup = join(dir, "order.json");
    writeFileSync(dup, JSON.stringify({ items: [{ id: "/canvas/page001" }, { id: "/canvas/page001" }] }), "utf-8");
    assert.throws(() => derivePageOrder(dup), /duplicate stem/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("segmentSources emits page meta and fails on unlisted stems", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-order-"));
  try {
    const order = join(dir, "order.json");
    writeFileSync(order, JSON.stringify({ items: [{ id: "/canvas/sample" }, { id: "/canvas/page001" }, { id: "/canvas/page-words" }] }), "utf-8");
    const pages = segmentSources([{ dir: join(FIXTURES, "sources-site"), mapping: null, pageOrderFrom: order, records: false, exclude: [] }]);
    const byRel = new Map(pages.map((p) => [p.relativePath, p.content]));
    assert.match(byRel.get("page001_l001.html") ?? "", /data-pagefind-meta="page:2"/);
    assert.match(byRel.get("sample_l001.html") ?? "", /data-pagefind-meta="page:1"/);
    assert.match(byRel.get("page001_p001.html") ?? "", /data-pagefind-meta="page:2"/);
    assert.throws(
      () => segmentSources([{ dir: join(FIXTURES, "sources-site"), mapping: null, pageOrderFrom: join(ORDER, "order-manifest.json"), records: false, exclude: [] }]),
      /not in page order document/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no page meta without order doc", () => {
  const pages = segmentSources([{ dir: join(FIXTURES, "sources-site"), mapping: null, pageOrderFrom: null, records: false, exclude: [] }]);
  assert.ok(pages.length > 0);
  assert.ok(pages.every((p) => !p.content.includes('data-pagefind-meta="page:')));
});
