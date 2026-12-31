// Paired multi-index / loader / resolution tests for the TS mirror.
// Expectations are identical to tests/test_indexer_multi.py (Python).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import {
  loadConfig,
  loadAllConfigs,
  normalizeIndexes,
  resolveIndex,
  selectIndexes,
  parseArgs,
  ConfigError,
  isPathInside,
} from "../../dist/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures");
const GOLDEN = join(FIXTURES, "golden");
const RESOLVED = JSON.parse(readFileSync(join(GOLDEN, "resolved-legacy.json"), "utf-8"));
const MULTI_RESOLVED = JSON.parse(readFileSync(join(GOLDEN, "multi-resolved.json"), "utf-8"));

function namedOf(fname) {
  return normalizeIndexes(loadAllConfigs(join(FIXTURES, fname)));
}

// ------------------------------------------------------------ legacy compat

for (const [key, fname] of [
  ["config", "config.yaml"],
  ["config-title", "config-title.yaml"],
  ["config-pagefind", "config-pagefind.yaml"],
]) {
  test(`legacy resolve matches golden (no CLI): ${key}`, () => {
    const cfg = loadConfig(join(FIXTURES, fname));
    const r = resolveIndex(cfg);
    const g = RESOLVED[key];
    assert.equal(r.sourceDir, g.files.source);
    assert.equal(r.outputDir, g.files.resolved_output_no_cli);
    assert.deepEqual(r.include, g.files.include);
    assert.deepEqual(r.exclude, g.files.exclude);
    assert.deepEqual(r.ignore, g.content_ignore);
    assert.equal(r.urlHandling, g.url_handling_default);
    assert.deepEqual(r.pagefindConfig, g.pagefind_normalized);
  });
}

test("cli output/source override config (deviation fence)", () => {
  const cfg = loadConfig(join(FIXTURES, "config.yaml"));
  assert.equal(resolveIndex(cfg, undefined, "cli/out").outputDir, "cli/out");
  assert.equal(resolveIndex(cfg, "cli/src").sourceDir, "cli/src");
});

test("legacy single index named index-1", () => {
  assert.deepEqual(namedOf("config.yaml").map((n) => n.name), ["index-1"]);
});

// ------------------------------------------------------------ multi loader

for (const fname of ["config-multi.yaml", "config-indexes.yaml", "config-indexes.json"]) {
  test(`multi loader names/order: ${fname}`, () => {
    assert.deepEqual(namedOf(fname).map((n) => n.name), ["blog", "docs"]);
  });
}

test("multi loader cross-format equivalence", () => {
  const stripped = (fname) =>
    namedOf(fname).map(({ name, config: c }) => [
      name, c.files.source, c.files.output, c.files.include, c.content.ignore, c.index,
    ]);
  const a = stripped("config-multi.yaml");
  assert.deepEqual(a, stripped("config-indexes.yaml"));
  assert.deepEqual(a, stripped("config-indexes.json"));
});

test("multi loadConfig returns first only", () => {
  for (const fname of ["config-multi.yaml", "config-indexes.yaml", "config-indexes.json"]) {
    const first = loadConfig(join(FIXTURES, fname));
    assert.equal(first.name, "blog");
    assert.equal(first.files.output, "tests/fixtures/out-multi-a");
  }
});

test("multi resolve matches golden", () => {
  const got = namedOf("config-multi.yaml").map(({ name, config }) => {
    const r = resolveIndex(config);
    return {
      name, source: r.sourceDir, output: r.outputDir, include: r.include,
      exclude: r.exclude, ignore: r.ignore, url_handling: r.urlHandling,
      pagefind_config: r.pagefindConfig,
    };
  });
  assert.deepEqual(got, MULTI_RESOLVED.multi);
});

test("default names and empty docs", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-multi-"));
  const base = "files:\n  source: s\ncontent:\n  ignore: []\nindex:\n  body: [x]\n";
  const p = join(dir, "c.yaml");
  writeFileSync(p, base + "---\n" + base + "---\n");
  assert.deepEqual(normalizeIndexes(loadAllConfigs(p)).map((n) => n.name), ["index-1", "index-2"]);
});

test("duplicate names rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-multi-"));
  const doc = "name: dup\nfiles:\n  source: s\ncontent:\n  ignore: []\nindex:\n  body: [x]\n";
  const p = join(dir, "c.yaml");
  writeFileSync(p, doc + "---\n" + doc);
  assert.throws(() => normalizeIndexes(loadAllConfigs(p)), /duplicate/);
});

test("mixed indexes and files rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-multi-"));
  const p = join(dir, "c.yaml");
  writeFileSync(p, "files:\n  source: s\nindexes:\n  - files:\n      source: s2\n");
  assert.throws(() => loadAllConfigs(p), /mixes/);
});

test("empty file rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-multi-"));
  const p = join(dir, "c.yaml");
  writeFileSync(p, "---\n");
  assert.throws(() => loadAllConfigs(p), ConfigError);
});

test("selectIndexes", () => {
  const named = namedOf("config-multi.yaml");
  assert.deepEqual(selectIndexes(named).map((n) => n.name), ["blog", "docs"]);
  assert.deepEqual(selectIndexes(named, ["docs"]).map((n) => n.name), ["docs"]);
  assert.deepEqual(selectIndexes(named, ["docs", "blog", "docs"]).map((n) => n.name), ["blog", "docs"]);
  assert.throws(() => selectIndexes(named, ["nope"]), /unknown index 'nope'.*blog, docs/);
});

test("resolve applyCli=false ignores CLI", () => {
  const docs = namedOf("config-multi.yaml")[1].config;
  const r = resolveIndex(docs, "cli/src", "cli/out", false);
  assert.equal(r.outputDir, "tests/fixtures/out-multi-b");
  assert.equal(r.sourceDir, "tests/fixtures/multi-site-b");
});

test("parseArgs --index repeatable and = form", () => {
  const a = parseArgs(["-c", "x.yaml", "--index", "docs", "--index=blog", "-o", "out"]);
  assert.deepEqual(a.index, ["docs", "blog"]);
  assert.equal(a.output, "out");
  const b = parseArgs(["-c", "x.yaml"]);
  assert.equal(b.index, undefined);
});

// ------------------------------------------------------------ e2e (binary-gated)

function binaryAvailable() {
  if (process.env.PAGEFIND_BINARY_PATH && existsSync(process.env.PAGEFIND_BINARY_PATH)) {
    return process.env.PAGEFIND_BINARY_PATH;
  }
  const cand = "/opt/homebrew/anaconda3/lib/python3.14/site-packages/pagefind_bin_extended/pagefind_extended";
  return existsSync(cand) ? cand : null;
}

function treeHashes(dir) {
  const result = {};
  const rec = (d, prefix) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) rec(join(d, e.name), rel);
      else result[rel] = createHash("sha256").update(readFileSync(join(d, e.name))).digest("hex");
    }
  };
  rec(dir, "");
  return result;
}

function runTsCli(args, cwd) {
  return spawnSync("node", [join(ROOT, "dist", "cli-bin.js"), ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, PAGEFIND_BINARY_PATH: binaryAvailable() ?? process.env.PAGEFIND_BINARY_PATH },
    timeout: 120000,
  });
}

test("e2e: multi-index builds all + golden trees + no stray pagefind", { skip: !binaryAvailable() }, () => {
  const a = join(FIXTURES, "out-multi-a");
  const b = join(FIXTURES, "out-multi-b");
  try {
    const res = runTsCli(["-c", join(FIXTURES, "config-multi.yaml")], ROOT);
    assert.equal(res.status, 0, (res.stdout ?? "") + (res.stderr ?? ""));
    assert.match(res.stdout + res.stderr, /Built 2 index\(es\): blog, docs/);
    for (const [dir, goldenName] of [[a, "multi-a"], [b, "multi-b"]]) {
      const tree = treeHashes(dir);
      const golden = JSON.parse(readFileSync(join(GOLDEN, "index-trees", `${goldenName}.json`), "utf-8"));
      assert.deepEqual(Object.keys(tree).sort(), Object.keys(golden).sort());
      for (const rel of Object.keys(tree)) assert.equal(tree[rel], golden[rel].sha256, rel);
    }
    assert.equal(existsSync(join(ROOT, "pagefind")), false);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
    rmSync(join(ROOT, "pagefind"), { recursive: true, force: true });
  }
});

test("e2e: --index selector builds only docs", { skip: !binaryAvailable() }, () => {
  const a = join(FIXTURES, "out-multi-a");
  const b = join(FIXTURES, "out-multi-b");
  try {
    const res = runTsCli(["-c", join(FIXTURES, "config-multi.yaml"), "--index", "docs"], ROOT);
    assert.equal(res.status, 0, (res.stdout ?? "") + (res.stderr ?? ""));
    assert.equal(existsSync(join(b, "pagefind-entry.json")), true);
    assert.equal(existsSync(a), false);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
    rmSync(join(ROOT, "pagefind"), { recursive: true, force: true });
  }
});

test("e2e: unknown --index exits 2", { skip: !binaryAvailable() }, () => {
  const res = runTsCli(["-c", join(FIXTURES, "config-multi.yaml"), "--index", "nope"], ROOT);
  assert.equal(res.status, 2);
  assert.match(res.stdout + res.stderr, /unknown index 'nope'/);
  assert.match(res.stdout + res.stderr, /blog/);
  assert.equal(existsSync(join(FIXTURES, "out-multi-a")), false);
});

test("e2e: continue on error exits 1", { skip: !binaryAvailable() }, () => {
  const good = join(FIXTURES, "out-multi-good");
  const bad = join(FIXTURES, "out-multi-bad");
  try {
    const res = runTsCli(["-c", join(FIXTURES, "config-multi-bad.yaml")], ROOT);
    assert.equal(res.status, 1, (res.stdout ?? "") + (res.stderr ?? ""));
    assert.equal(existsSync(join(good, "pagefind-entry.json")), true);
    assert.match(res.stdout + res.stderr, /Failed 1 index\(es\): bad/);
  } finally {
    rmSync(good, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
    rmSync(join(ROOT, "pagefind"), { recursive: true, force: true });
  }
});

test("e2e: legacy custom -o writes there, no stray ./pagefind", { skip: !binaryAvailable() }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "pf-legacy-"));
  const site = join(tmp, "site", "sub");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"),
    '<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><div class="content-container"><h1 class="post-title">Hello</h1><p>Body text.</p></div></body></html>');
  const cfg = join(tmp, "c.yaml");
  writeFileSync(cfg,
    "files:\n  source: " + site + "\n  include: ['**/*.html']\ncontent:\n  ignore: ['DO_NOT_MATCH']\nindex:\n  body: [.content-container]\n");
  const out = join(tmp, "custom-out");
  const cwd = join(tmp, "work");
  mkdirSync(cwd, { recursive: true });
  try {
    const res = runTsCli(["-c", cfg, "-o", out], cwd);
    assert.equal(res.status, 0, (res.stdout ?? "") + (res.stderr ?? ""));
    assert.equal(existsSync(join(out, "pagefind-entry.json")), true);
    assert.equal(existsSync(join(cwd, "pagefind")), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ guards (failures-only strictness)

const validCfg = () => ({ files: { source: "s" }, content: { ignore: [] }, index: { body: ["x"] } });

for (const [label, mut, msg] of [
  ["files null", (c) => { c.files = null; }, "'files:' section must be a mapping"],
  ["files list", (c) => { c.files = []; }, "'files:' section must be a mapping"],
  ["files str", (c) => { c.files = "x"; }, "'files:' section must be a mapping"],
  ["content null", (c) => { c.content = null; }, "'content:' section must be a mapping"],
  ["content str", (c) => { c.content = "x"; }, "'content:' section must be a mapping"],
  ["index null", (c) => { c.index = null; }, "'index:' section must be a mapping"],
  ["index list", (c) => { c.index = []; }, "'index:' section must be a mapping"],
  ["source null", (c) => { c.files.source = null; }, "No source directory configured (set files.source or -s/--source)"],
  ["source empty", (c) => { c.files.source = ""; }, "'files.source' must be a non-empty string path"],
  ["source int", (c) => { c.files.source = 42; }, "'files.source' must be a non-empty string path"],
  ["output empty", (c) => { c.files.output = ""; }, "'files.output' must be a non-empty string path"],
  ["output int", (c) => { c.files.output = 42; }, "'files.output' must be a non-empty string path"],
]) {
  test(`resolve guards reject: ${label}`, () => {
    const cfg = validCfg();
    mut(cfg);
    assert.throws(() => resolveIndex(cfg), (e) => e instanceof ConfigError && e.message === msg);
  });
}

test("resolve null output means default", () => {
  const cfg = validCfg();
  cfg.files.output = null;
  assert.equal(resolveIndex(cfg).outputDir, join("s", "pagefind"));
});

test("resolve CLI empty rejected", () => {
  assert.throws(() => resolveIndex(validCfg(), undefined, ""), /must be a non-empty string path/);
  assert.throws(() => resolveIndex(validCfg(), "  "), /must be a non-empty string path/);
});

test("isPathInside", () => {
  assert.equal(isPathInside("docs/index", "docs"), true);
  assert.equal(isPathInside("docs", "docs"), true);
  assert.equal(isPathInside("docs/../docs2", "docs"), false);
  assert.equal(isPathInside("docs2/index", "docs"), false);
  assert.equal(isPathInside("other", "docs"), false);
});

test("e2e: duplicate resolved output warns", { skip: !binaryAvailable() }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "pf-dup-"));
  const site = join(tmp, "site", "sub");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "index.html"),
    '<!DOCTYPE html><html lang="en"><body><div class="content-container"><p>Hi</p></div></body></html>');
  const doc = (n) =>
    `name: ${n}\nfiles:\n  source: ${site}\n  include: ['**/*.html']\ncontent:\n  ignore: ['NOPE']\nindex:\n  body: [.content-container]\n`;
  const cfg = join(tmp, "dup.yaml");
  writeFileSync(cfg, doc("a") + "---\n" + doc("b"));
  try {
    const res = runTsCli(["-c", cfg], tmp);
    assert.equal(res.status, 0, (res.stdout ?? "") + (res.stderr ?? ""));
    assert.match(res.stdout + res.stderr, /share output directory/);
    assert.match(res.stdout + res.stderr, /Indexes 'a' and 'b'/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
