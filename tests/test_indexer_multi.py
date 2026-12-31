"""Loader / resolution / multi-index tests (Python reference implementation).

Pairs with ts/test/multi-index.test.mjs (identical expectations) and with
the legacy goldens under tests/fixtures/golden/.
"""
import json
import os
import pathlib
import subprocess
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
from indexer.pagefind_indexer import (  # noqa: E402
    ConfigError,
    _is_path_inside,
    load_all_configs,
    load_config,
    normalize_indexes,
    resolve_index,
    select_indexes,
)

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures"
GOLDEN = FIXTURES / "golden"
RESOLVED_LEGACY = json.loads((GOLDEN / "resolved-legacy.json").read_text(encoding="utf-8"))
MULTI_RESOLVED = json.loads((GOLDEN / "multi-resolved.json").read_text(encoding="utf-8"))


def named_of(fname):
    return normalize_indexes(load_all_configs(str(FIXTURES / fname)))


# ---------------------------------------------------------- legacy compat

@pytest.mark.parametrize("key,fname", [
    ("config", "config.yaml"),
    ("config-title", "config-title.yaml"),
    ("config-pagefind", "config-pagefind.yaml"),
])
def test_legacy_load_config_matches_golden(key, fname):
    cfg = load_config(str(FIXTURES / fname))
    golden = RESOLVED_LEGACY[key]
    files = cfg.get("files", {})
    assert files.get("source") == golden["files"]["source"]
    assert files.get("output") == golden["files"]["output"]
    assert files.get("include", ["**/*.htm", "**/*.html"]) == golden["files"]["include"]
    assert files.get("exclude") == golden["files"]["exclude"]
    assert (cfg.get("content") or {}).get("ignore") == golden["content_ignore"]


@pytest.mark.parametrize("key,fname", [
    ("config", "config.yaml"),
    ("config-title", "config-title.yaml"),
    ("config-pagefind", "config-pagefind.yaml"),
])
def test_legacy_resolve_matches_golden_no_cli(key, fname):
    cfg = load_config(str(FIXTURES / fname))
    r = resolve_index(cfg)
    golden = RESOLVED_LEGACY[key]["files"]
    assert r["source_dir"] == golden["source"]
    assert r["output_dir"] == golden["resolved_output_no_cli"]
    assert r["include"] == golden["include"]
    assert r["exclude"] == golden["exclude"]
    assert r["ignore"] == RESOLVED_LEGACY[key]["content_ignore"]
    assert r["url_handling"] == RESOLVED_LEGACY[key]["url_handling_default"]
    assert r["pagefind_config"] == RESOLVED_LEGACY[key]["pagefind_normalized"]


def test_cli_output_overrides_config_deviation():
    """Deviation fence: docs/cli.md promises CLI wins; pre-fix code let
    config win. This is the ONLY intentional resolution change vs legacy."""
    cfg = load_config(str(FIXTURES / "config.yaml"))
    r = resolve_index(cfg, cli_output="cli/out")
    assert r["output_dir"] == "cli/out"  # was 'tests/fixtures/out' before the fix
    r2 = resolve_index(cfg, cli_source="cli/src")
    assert r2["source_dir"] == "cli/src"
    # pathlib.Path CLI values (argparse) normalize to str:
    r3 = resolve_index(cfg, cli_output=pathlib.Path("cli/out2"))
    assert r3["output_dir"] == "cli/out2" and isinstance(r3["output_dir"], str)


def test_legacy_single_index_named_index_1(tmp_path):
    named = named_of("config.yaml")
    assert [n for n, _ in named] == ["index-1"]
    # explicit name in a legacy-shaped single config is honoured:
    p = tmp_path / "c.yaml"
    p.write_text("name: solo\nfiles:\n  source: s\ncontent:\n  ignore: []\nindex:\n  body: [x]\n")
    assert [n for n, _ in normalize_indexes(load_all_configs(str(p)))] == ["solo"]


# ---------------------------------------------------------- multi-index loader

@pytest.mark.parametrize("fname", ["config-multi.yaml", "config-indexes.yaml", "config-indexes.json"])
def test_multi_loader_names_and_order(fname):
    named = named_of(fname)
    assert [n for n, _ in named] == ["blog", "docs"]


def test_multi_loader_cross_format_equivalence():
    def stripped(fname):
        return [(n, c["files"]["source"], c["files"]["output"], c["files"]["include"],
                 c["content"]["ignore"], c["index"]) for n, c in named_of(fname)]
    a = stripped("config-multi.yaml")
    assert a == stripped("config-indexes.yaml") == stripped("config-indexes.json")


def test_multi_load_config_returns_first_only():
    for fname in ("config-multi.yaml", "config-indexes.yaml", "config-indexes.json"):
        first = load_config(str(FIXTURES / fname))
        assert first["name"] == "blog"
        assert first["files"]["output"] == "tests/fixtures/out-multi-a"


def test_multi_resolve_matches_golden():
    named = named_of("config-multi.yaml")
    got = []
    for name, cfg in named:
        r = resolve_index(cfg)
        got.append({"name": name, "source": r["source_dir"], "output": r["output_dir"],
                    "include": r["include"], "exclude": r["exclude"], "ignore": r["ignore"],
                    "url_handling": r["url_handling"], "pagefind_config": r["pagefind_config"]})
    assert got == MULTI_RESOLVED["multi"]


def test_default_names_and_empty_docs(tmp_path):
    p = tmp_path / "c.yaml"
    base = "files:\n  source: s\ncontent:\n  ignore: []\nindex:\n  body: [x]\n"
    p.write_text(base + "---\n" + base + "---\n")  # trailing empty doc skipped
    assert [n for n, _ in normalize_indexes(load_all_configs(str(p)))] == ["index-1", "index-2"]
    # same file without trailing separators loads identically
    p2 = tmp_path / "c2.yaml"
    p2.write_text(base)
    assert [n for n, _ in normalize_indexes(load_all_configs(str(p2)))] == ["index-1"]


def test_duplicate_names_rejected(tmp_path):
    p = tmp_path / "c.yaml"
    doc = "name: dup\nfiles:\n  source: s\ncontent:\n  ignore: []\nindex:\n  body: [x]\n"
    p.write_text(doc + "---\n" + doc)
    with pytest.raises(ConfigError, match="duplicate"):
        normalize_indexes(load_all_configs(str(p)))


def test_mixed_indexes_and_files_rejected(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text("files:\n  source: s\nindexes:\n  - files:\n      source: s2\n")
    with pytest.raises(ConfigError, match="mixes"):
        load_all_configs(str(p))


def test_empty_file_rejected(tmp_path):
    p = tmp_path / "c.yaml"
    p.write_text("---\n")
    with pytest.raises(ConfigError):
        load_all_configs(str(p))


def test_select_indexes(tmp_path):
    named = named_of("config-multi.yaml")
    assert [n for n, _ in select_indexes(named, None)] == ["blog", "docs"]
    assert [n for n, _ in select_indexes(named, ["docs"])] == ["docs"]
    # config order regardless of flag order; duplicates deduped
    assert [n for n, _ in select_indexes(named, ["docs", "blog", "docs"])] == ["blog", "docs"]
    with pytest.raises(ConfigError, match="unknown index 'nope'.*blog, docs"):
        select_indexes(named, ["nope"])


def test_resolve_apply_cli_false(tmp_path):
    cfg = named_of("config-multi.yaml")[1][1]  # docs
    r = resolve_index(cfg, cli_output="cli/out", cli_source="cli/src", apply_cli=False)
    assert r["output_dir"] == "tests/fixtures/out-multi-b"
    assert r["source_dir"] == "tests/fixtures/multi-site-b"


def test_resolve_default_output_per_index(tmp_path):
    cfg = {"files": {"source": "some/src"}, "content": {"ignore": []}, "index": {"body": ["x"]}}
    r = resolve_index(cfg)
    assert r["output_dir"] == os.path.join("some/src", "pagefind")


# ---------------------------------------------------------- e2e (binary-gated)

def _pagefind_binary():
    import shutil as _sh
    b = os.environ.get("PAGEFIND_BINARY_PATH")
    if b and pathlib.Path(b).exists():
        return b
    cand = "/opt/homebrew/anaconda3/lib/python3.14/site-packages/pagefind_bin_extended/pagefind_extended"
    if pathlib.Path(cand).exists():
        return cand
    return _sh.which("pagefind_extended") or _sh.which("pagefind")


def _run_cli(args, cwd):
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT)
    return subprocess.run(
        [sys.executable, "-m", "indexer.pagefind_indexer", *args],
        cwd=str(cwd), capture_output=True, text=True, env=env, timeout=120,
    )


def _tree_hashes(d: pathlib.Path):
    import hashlib
    out = {}
    for p in sorted(d.rglob("*")):
        if p.is_file():
            out[str(p.relative_to(d))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


@pytest.mark.skipif(not _pagefind_binary(), reason="no pagefind binary available")
def test_e2e_legacy_no_stray_pagefind(tmp_path):
    out = tmp_path / "custom-out"
    cwd = tmp_path / "work"
    cwd.mkdir()
    cfg = ROOT / "examples" / "pagefind-index.yaml"
    # use fixture config instead (example points at docs/ which doesn't exist)
    cfg = FIXTURES / "config.yaml"
    site = tmp_path / "site" / "sub"
    site.mkdir(parents=True)
    (site / "index.html").write_text(
        '<!DOCTYPE html><html lang="en"><head><title>T</title></head><body>'
        '<div class="content-container"><h1 class="post-title">Hello</h1><p>Body text.</p></div>'
        "</body></html>", encoding="utf-8")
    user_cfg = tmp_path / "c.yaml"
    user_cfg.write_text(
        "files:\n"
        f"  source: {site}\n"
        "  include: ['**/*.html']\n"
        "content:\n  ignore: ['DO_NOT_MATCH']\n"
        "index:\n  body: [.content-container]\n", encoding="utf-8")
    res = _run_cli(["-c", str(user_cfg), "-o", str(out)], cwd=cwd)
    assert res.returncode == 0, res.stderr[-2000:]
    assert (out / "pagefind-entry.json").exists()
    assert not (cwd / "pagefind").exists(), "stray ./pagefind written (double-write bug)"


@pytest.mark.skipif(not _pagefind_binary(), reason="no pagefind binary available")
def test_e2e_multi_all_and_golden(tmp_path):
    for outdir in ("out-multi-a", "out-multi-b"):
        d = FIXTURES / outdir
        assert not d.exists(), f"leftover {outdir} from previous run"
    res = _run_cli(["-c", str(FIXTURES / "config-multi.yaml")], cwd=ROOT)
    assert res.returncode == 0, res.stderr[-2000:]
    assert "Built 2 index(es): blog, docs" in (res.stdout + res.stderr)
    try:
        for key, golden_name in (("out-multi-a", "multi-a"), ("out-multi-b", "multi-b")):
            tree = _tree_hashes(FIXTURES / key)
            golden = json.loads((GOLDEN / "index-trees" / f"{golden_name}.json").read_text(encoding="utf-8"))
            assert sorted(tree) == sorted(golden)
            for rel, h in tree.items():
                assert h == golden[rel]["sha256"], rel
        assert not (ROOT / "pagefind").exists()
    finally:
        import shutil
        for outdir in ("out-multi-a", "out-multi-b"):
            shutil.rmtree(FIXTURES / outdir, ignore_errors=True)
        shutil.rmtree(ROOT / "pagefind", ignore_errors=True)


@pytest.mark.skipif(not _pagefind_binary(), reason="no pagefind binary available")
def test_e2e_multi_index_selector(tmp_path):
    res = _run_cli(["-c", str(FIXTURES / "config-multi.yaml"), "--index", "docs"], cwd=ROOT)
    assert res.returncode == 0, res.stderr[-2000:]
    try:
        assert (FIXTURES / "out-multi-b" / "pagefind-entry.json").exists()
        assert not (FIXTURES / "out-multi-a").exists()
    finally:
        import shutil
        shutil.rmtree(FIXTURES / "out-multi-a", ignore_errors=True)
        shutil.rmtree(FIXTURES / "out-multi-b", ignore_errors=True)
        shutil.rmtree(ROOT / "pagefind", ignore_errors=True)


@pytest.mark.skipif(not _pagefind_binary(), reason="no pagefind binary available")
def test_e2e_unknown_index_exit_2(tmp_path):
    res = _run_cli(["-c", str(FIXTURES / "config-multi.yaml"), "--index", "nope"], cwd=ROOT)
    assert res.returncode == 2
    assert "unknown index 'nope'" in (res.stdout + res.stderr)
    assert "blog" in (res.stdout + res.stderr) and "docs" in (res.stdout + res.stderr)
    assert not (FIXTURES / "out-multi-a").exists()


@pytest.mark.skipif(not _pagefind_binary(), reason="no pagefind binary available")
def test_e2e_continue_on_error(tmp_path):
    res = _run_cli(["-c", str(FIXTURES / "config-multi-bad.yaml")], cwd=ROOT)
    assert res.returncode == 1, res.stdout[-1000:] + res.stderr[-1000:]
    try:
        assert (FIXTURES / "out-multi-good" / "pagefind-entry.json").exists()
        assert "good" in (res.stdout + res.stderr)
        assert "Failed 1 index(es): bad" in (res.stdout + res.stderr)
    finally:
        import shutil
        shutil.rmtree(FIXTURES / "out-multi-good", ignore_errors=True)
        shutil.rmtree(FIXTURES / "out-multi-bad", ignore_errors=True)
        shutil.rmtree(ROOT / "pagefind", ignore_errors=True)


# ---------------------------------------------------------- guards (failures-only strictness)

import copy as _copy  # noqa: E402


def _valid_cfg(**over):
    cfg = {"files": {"source": "s"}, "content": {"ignore": []}, "index": {"body": ["x"]}}
    cfg.update(over)
    return cfg


@pytest.mark.parametrize("label,mut,msg", [
    ("files null", lambda c: c.update(files=None), "'files:' section must be a mapping"),
    ("files list", lambda c: c.update(files=[]), "'files:' section must be a mapping"),
    ("files str", lambda c: c.update(files="x"), "'files:' section must be a mapping"),
    ("content null", lambda c: c.update(content=None), "'content:' section must be a mapping"),
    ("content str", lambda c: c.update(content="x"), "'content:' section must be a mapping"),
    ("index null", lambda c: c.update(index=None), "'index:' section must be a mapping"),
    ("index list", lambda c: c.update(index=[]), "'index:' section must be a mapping"),
    ("source null", lambda c: c["files"].update(source=None),
     "No source directory configured (set files.source or -s/--source)"),
    ("source empty", lambda c: c["files"].update(source=""),
     "'files.source' must be a non-empty string path"),
    ("source int", lambda c: c["files"].update(source=42),
     "'files.source' must be a non-empty string path"),
    ("output empty", lambda c: c["files"].update(output=""),
     "'files.output' must be a non-empty string path"),
    ("output int", lambda c: c["files"].update(output=42),
     "'files.output' must be a non-empty string path"),
])
def test_resolve_guards_reject(label, mut, msg):
    cfg = _valid_cfg()
    mut(cfg)
    with pytest.raises(ConfigError, match=msg.replace("(", r"\(").replace(")", r"\)")):
        resolve_index(cfg)


def test_resolve_null_output_means_default():
    cfg = _valid_cfg()
    cfg["files"]["output"] = None
    assert resolve_index(cfg)["output_dir"] == os.path.join("s", "pagefind")


def test_resolve_cli_empty_rejected():
    with pytest.raises(ConfigError, match="must be a non-empty string path"):
        resolve_index(_valid_cfg(), cli_output="")
    with pytest.raises(ConfigError, match="must be a non-empty string path"):
        resolve_index(_valid_cfg(), cli_source="  ")


def test_resolve_frozen_shape_still_ok():
    # Every currently-working shape resolves unchanged (failures-only):
    cfg = _valid_cfg()
    cfg["files"]["output"] = "o"
    r = resolve_index(cfg)
    assert (r["source_dir"], r["output_dir"]) == ("s", "o")


def test_is_path_inside():
    assert _is_path_inside("docs/index", "docs")
    assert _is_path_inside("docs", "docs")
    assert _is_path_inside("docs/../docs2", "docs") is False
    assert not _is_path_inside("docs2/index", "docs")
    assert not _is_path_inside("other", "docs")


@pytest.mark.skipif(not _pagefind_binary(), reason="no pagefind binary available")
def test_e2e_duplicate_resolved_output_warns(tmp_path):
    # Two indexes sharing a source + default output collide on resolved dirs.
    site = tmp_path / "site" / "sub"
    site.mkdir(parents=True)
    (site / "index.html").write_text(
        '<!DOCTYPE html><html lang="en"><body><div class="content-container"><p>Hi</p></div></body></html>',
        encoding="utf-8")
    doc = ("name: {n}\nfiles:\n  source: {s}\n  include: ['**/*.html']\n"
           "content:\n  ignore: ['NOPE']\nindex:\n  body: [.content-container]\n")
    cfg = tmp_path / "dup.yaml"
    cfg.write_text(doc.format(n="a", s=site) + "---\n" + doc.format(n="b", s=site),
                   encoding="utf-8")
    res = _run_cli(["-c", str(cfg)], cwd=tmp_path)
    assert res.returncode == 0, res.stderr[-2000:]
    out = res.stdout + res.stderr
    assert "share output directory" in out
    assert f"Indexes 'a' and 'b'" in out

