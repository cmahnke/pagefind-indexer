// Extraction-time alias folding mirror tests (parity with tests/test_aliasfold.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractFacets, loadEntitiesTable, preprocessHtmlFile, segmentSources } from "../../dist/index.js";

const TEI_ENTITY = `<?xml version="1.0"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <facsimile><surface lrx="1000" lry="1000">
    <zone type="line" xml:id="l1" points="0,0 500,0 500,50 0,50">
      <zone type="word" xml:id="w1" points="0,0 100,0 100,20 0,20"/>
      <zone type="word" xml:id="w2" points="110,0 300,0 300,20 110,20"/>
    </zone>
  </surface></facsimile>
  <text><body><p><placeName><w facs="#w1">Wgd</w></placeName> <w facs="#w2">town</w></p></body></text>
</TEI>
`;

/**
 * @param {string} dir
 * @returns {string}
 */
function setupEntities(dir) {
  const p = join(dir, "entities.yaml");
  writeFileSync(p,
    'place:\n  Wernigerode:\n    aliases: [Wernigerode, Wgd]\n    authority: GND\n    id: "4065649-4"\n    uri: "https://d-nb.info/gnd/4065649-4"\n', "utf-8");
  return p;
}

test("loadEntitiesTable shapes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-alias-"));
  try {
    const { aliasMaps } = loadEntitiesTable(setupEntities(dir));
    assert.deepEqual(aliasMaps, { place: { Wernigerode: "Wernigerode", Wgd: "Wernigerode" } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("segmented spans folded with table, raw without", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-alias-"));
  try {
    const src = join(dir, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "001_alias.xml"), TEI_ENTITY, "utf-8");
    const { aliasMaps } = loadEntitiesTable(setupEntities(dir));

    const folded = segmentSources(
      [{ dir: src, mapping: null, pageOrderFrom: null, records: false, exclude: [] }],
      undefined,
      extractFacets,
      aliasMaps,
    );
    assert.match(folded[0]?.content ?? "", /data-pagefind-filter="place" hidden>Wernigerode</);

    const raw = segmentSources(
      [{ dir: src, mapping: null, pageOrderFrom: null, records: false, exclude: [] }],
      undefined,
      extractFacets,
    );
    assert.match(raw[0]?.content ?? "", /data-pagefind-filter="place" hidden>Wgd</);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preprocess filter values folded with table", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-alias-"));
  try {
    const html = join(dir, "p.html");
    writeFileSync(html,
      '<html lang="de"><body><div class="content-container"><p>Wgd.</p></div></body></html>', "utf-8");
    const config = {
      body: [".content-container"],
      filter: { place: [{ p: { function: "normalize" } }] },
    };
    const { aliasMaps } = loadEntitiesTable(setupEntities(dir));
    const folded = await preprocessHtmlFile(html, config, { entitiesAliasMaps: aliasMaps });
    assert.match(folded ?? "", /data-pagefind-filter-place="Wernigerode"/);
    const raw = await preprocessHtmlFile(html, config);
    assert.match(raw ?? "", /data-pagefind-filter-place="Wgd"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
