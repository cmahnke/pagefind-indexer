// Multi-canvas segmentation mirror tests (parity with tests/test_multicanvas.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { parseDocuments, segmentSources } from "../../dist/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures");
const MULTI = join(FIXTURES, "sources-site", "multi.tei.xml");

test("parseDocuments multi-canvas TEI", () => {
  const docs = parseDocuments(MULTI);
  assert.deepEqual(docs.map((d) => d.stem), ["alpha", "beta", "empty"]);
  assert.deepEqual(docs.map((d) => [d.img_w, d.img_h]), [[1000, 1400], [1200, 1500], [800, 900]]);
  assert.deepEqual(docs.map((d) => d.lines.map((l) => l.line_id)),
    [["a-l001", "a-l002"], ["b-l001"], []]);
});

test("segmentSources per-document page enumeration + doc meta/filter", () => {
  const pages = segmentSources([{ dir: join(FIXTURES, "sources-site"), mapping: null, records: false, exclude: [] }]);
  const byRel = new Map(pages.map((p) => [p.relativePath, p.content]));
  assert.match(byRel.get("page001_l001.html") ?? "", /data-pagefind-meta="doc:001_page001"/);
  assert.match(byRel.get("alpha_l001.html") ?? "", /data-pagefind-meta="doc:multi\.tei"/);
  assert.match(byRel.get("alpha_l001.html") ?? "", /data-pagefind-meta="page:1"/);
  assert.match(byRel.get("beta_l001.html") ?? "", /data-pagefind-meta="page:2"/);
  assert.match(byRel.get("page-words_l001.html") ?? "", /data-pagefind-meta="page:1"/);
  assert.match(byRel.get("sample.alto/sample_l001.html") ?? "", /data-pagefind-meta="doc:sample\.alto"/);
  assert.match(byRel.get("sample/sample_l001.html") ?? "", /data-pagefind-meta="doc:sample"/);
  assert.ok(pages.every((p) => p.content.includes('data-pagefind-meta="page:')));
  assert.ok(pages.every((p) => p.content.includes('data-pagefind-meta="doc:')));
  assert.ok(pages.every((p) => p.content.includes('data-pagefind-filter="doc"')));
});

test("two documents: per-doc pages; colliding stems namespaced", () => {
  const pages = segmentSources([{ dir: join(FIXTURES, "two-docs"), mapping: null, records: false, exclude: [] }]);
  const byRel = new Map(pages.map((p) => [p.relativePath, p.content]));
  assert.match(byRel.get("a1_l001.html") ?? "", /data-pagefind-meta="doc:a"/);
  assert.match(byRel.get("a1_l001.html") ?? "", /data-pagefind-filter="doc"[^>]*>a</);
  assert.match(byRel.get("a2_l001.html") ?? "", /data-pagefind-meta="page:2"/);
  assert.match(byRel.get("b1_l001.html") ?? "", /data-pagefind-meta="doc:b"/);
  assert.match(byRel.get("b1_l001.html") ?? "", /data-pagefind-meta="page:1"/);
  const dir = mkdtempSync(join(tmpdir(), "pf-collide-"));
  try {
    const pages2 = segmentSources([{ dir: join(FIXTURES, "collide-docs"), mapping: null, records: true, exclude: [] }], dir);
    const rels = pages2.map((pg) => pg.relativePath);
    assert.ok(rels.includes("x/page001_l001.html"));
    assert.ok(rels.includes("y/page001_l001.html"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("undeterminable and duplicate canvas stems fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-multi-"));
  try {
    const noStem = join(dir, "multi.xml");
    writeFileSync(noStem,
      '<?xml version="1.0"?><TEI xmlns="http://www.tei-c.org/ns/1.0"><facsimile>' +
      '<surface lrx="100" lry="100"><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l1"/></surface>' +
      '<surface lrx="100" lry="100"><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l2"/></surface>' +
      "</facsimile><text><body><p>x</p></body></text></TEI>", "utf-8");
    assert.throws(() => parseDocuments(noStem), /no determinable stem/);
    const dup = join(dir, "dup.xml");
    writeFileSync(dup,
      '<?xml version="1.0"?><TEI xmlns="http://www.tei-c.org/ns/1.0"><facsimile>' +
      '<surface lrx="100" lry="100"><graphic url="images/dup.jpg"/><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l1"/></surface>' +
      '<surface lrx="100" lry="100"><graphic url="images/dup.jpg"/><zone type="line" points="0,0 10,0 10,10 0,10" xml:id="l2"/></surface>' +
      "</facsimile><text><body><p>x</p></body></text></TEI>", "utf-8");
    assert.throws(() => parseDocuments(dup), /duplicate canvas stem/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
