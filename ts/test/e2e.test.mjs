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

function listFiles(dir, base) {
  const out = [];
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

function readTree(dir) {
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
  const bin = binaryAvailable();
  const outDir = join(FIXTURES, "out");
  const pyOut = mkdtempSync(join(tmpdir(), "pf-py-"));
  const tsOut = mkdtempSync(join(tmpdir(), "pf-ts-"));
  try {
    // Python run (writes to tests/fixtures/out per config).
    execFileSync("pagefind-indexer", ["-c", CONFIG], { cwd: ROOT, stdio: "pipe" });
    cpSync(outDir, pyOut, { recursive: true });
    rmSync(outDir, { recursive: true, force: true });
    const cwdPagefind = join(ROOT, "pagefind");
    if (existsSync(cwdPagefind)) rmSync(cwdPagefind, { recursive: true, force: true });

    // TS run.
    execFileSync("node", [join(ROOT, "dist", "cli-bin.js"), "-c", CONFIG], {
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
  } finally {
    rmSync(pyOut, { recursive: true, force: true });
    rmSync(tsOut, { recursive: true, force: true });
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
    const cwdPagefind = join(ROOT, "pagefind");
    if (existsSync(cwdPagefind)) rmSync(cwdPagefind, { recursive: true, force: true });
  }
});
