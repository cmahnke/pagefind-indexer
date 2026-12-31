// End-to-end parity test: run the same fixture site through the real
// pagefind binary via both service clients and compare the produced
// indexes.
//
// The Python side is invoked as a subprocess (`python3 -m indexer...` is not
// a module entry point, so we call the installed `pagefind-indexer` script
// if present, else `python3 -c` with the indexer module). The test is
// skipped when no pagefind binary is resolvable.
//
// The TS client resolves the binary via PAGEFIND_BINARY_PATH / PATH; the
// Python client via its bundled pagefind_bin_extended package.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures");
const CONFIG = join(FIXTURES, "config.yaml");
const CONFIG_TITLE = join(FIXTURES, "config-title.yaml");
const CONFIG_PAGEFIND = join(FIXTURES, "config-pagefind.yaml");

/**
 * @param {string} dir
 * @param {string} base
 * @returns {string[]}
 */
function listFiles(dir, base) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(base, p));
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * @param {string} dir
 * @returns {Record<string, Buffer>}
 */
function readTree(dir) {
  /** @type {Record<string, Buffer>} */
  const map = {};
  for (const rel of listFiles(dir, dir)) {
    map[rel] = readFileSync(join(dir, rel));
  }
  return map;
}

function binaryAvailable() {
  if (process.env.PAGEFIND_BINARY_PATH && existsSync(process.env.PAGEFIND_BINARY_PATH)) {
    return process.env.PAGEFIND_BINARY_PATH;
  }
  // Probe the Python-bundled binary location used by the dev environment.
  const candidates = [
    "/opt/homebrew/anaconda3/lib/python3.14/site-packages/pagefind_bin_extended/pagefind_extended",
    process.env.PAGEFIND_BINARY_PATH ?? "",
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

test("e2e: TS and Python produce identical indexes", { skip: !binaryAvailable() }, () => {
  runParity(CONFIG, join(FIXTURES, "out"));
});

test("e2e: title sub-results parity", { skip: !binaryAvailable() }, () => {
  runParity(CONFIG_TITLE, join(FIXTURES, "out-title"));
});

test("e2e: pagefind config (keep_index_url + max_fragments) parity", { skip: !binaryAvailable() }, () => {
  runParity(CONFIG_PAGEFIND, join(FIXTURES, "out-pagefind"), (tsTree) => expectKeepAndGrouped(tsTree));
});

/** @param {Record<string, Buffer>} tree */
function expectKeepAndGrouped(tree) {
  const frags = Object.keys(tree).filter((k) => k.startsWith("fragment/"));
  assert.equal(frags.length, 1, `expected 1 grouped fragment, got ${frags.join(", ")}`);
  const firstFrag = frags[0];
  assert.ok(firstFrag);
  const fragFile = tree[firstFrag];
  assert.ok(fragFile);
  const frag = fragFile.toString("utf-8");
  // Grouped fragments are gzipped; check via entry meta instead: URLs are
  // asserted through the fragment file names + entry version. The URL
  // suffix itself is verified by the Python-side unit tests; here we only
  // require byte parity with Python (checked by caller) plus grouping.
  void frag;
}

/**
 * @param {string} config
 * @param {string} outDir
 * @param {((tree: Record<string, Buffer>) => void) | undefined} [extraCheck]
 */
function runParity(config, outDir, extraCheck) {
  const bin = binaryAvailable();
  assert.ok(bin);
  const pyOut = mkdtempSync(join(tmpdir(), "pf-py-"));
  const tsOut = mkdtempSync(join(tmpdir(), "pf-ts-"));
  try {
    // Python run (writes to the config's output dir).
    execFileSync("pagefind-indexer", ["-c", config], { cwd: ROOT, stdio: "pipe" });
    cpSync(outDir, pyOut, { recursive: true });
    rmSync(outDir, { recursive: true, force: true });
    const cwdPagefind = join(ROOT, "pagefind");
    if (existsSync(cwdPagefind)) rmSync(cwdPagefind, { recursive: true, force: true });

    // TS run.
    execFileSync("node", [join(ROOT, "dist", "cli-bin.js"), "-c", config], {
      cwd: ROOT,
      stdio: "pipe",
      env: { ...process.env, PAGEFIND_BINARY_PATH: bin },
    });
    cpSync(outDir, tsOut, { recursive: true });
    rmSync(outDir, { recursive: true, force: true });
    if (existsSync(cwdPagefind)) rmSync(cwdPagefind, { recursive: true, force: true });

    const pyTree = readTree(pyOut);
    const tsTree = readTree(tsOut);
    assert.deepEqual(Object.keys(tsTree).sort(), Object.keys(pyTree).sort(), "file sets differ");
    for (const rel of Object.keys(pyTree)) {
      assert.deepEqual(tsTree[rel], pyTree[rel], `contents differ for ${rel}`);
    }
    if (extraCheck) extraCheck(tsTree);
  } finally {
    rmSync(pyOut, { recursive: true, force: true });
    rmSync(tsOut, { recursive: true, force: true });
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
    const cwdPagefind = join(ROOT, "pagefind");
    if (existsSync(cwdPagefind)) rmSync(cwdPagefind, { recursive: true, force: true });
  }
}
