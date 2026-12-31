#!/usr/bin/env python3
"""Capture legacy golden snapshots with the CURRENT (pre-refactor) code.

Run manually before/periodically; not part of the test suite.
Usage: python3 tests/fixtures/golden/capture_goldens.py
"""
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "tests" / "fixtures"
GOLDEN = FIXTURES / "golden"

sys.path.insert(0, str(ROOT))
from indexer.pagefind_indexer import default_include, load_config, normalize_pagefind_config  # noqa: E402


def sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tree_hashes(d: pathlib.Path):
    out = {}
    for p in sorted(d.rglob("*")):
        if p.is_file():
            out[str(p.relative_to(d))] = {"sha256": sha256(p), "size": p.stat().st_size}
    return out


def resolved_entry(cfg_path: pathlib.Path):
    cfg = load_config(str(cfg_path))
    files = cfg.get("files", {})
    source = files.get("source")
    output = files.get("output") or (os.path.join(source, "pagefind") if source else None)
    return {
        "files": {
            "source": source,
            "output": files.get("output"),
            "resolved_output_no_cli": output,
            "include": files.get("include", default_include),
            "exclude": files.get("exclude"),
        },
        "content_ignore": (cfg.get("content") or {}).get("ignore"),
        "url_handling_default": cfg.get("url_handling", "default"),
        "pagefind_normalized": normalize_pagefind_config(cfg.get("pagefind")),
    }


def main():
    GOLDEN.mkdir(parents=True, exist_ok=True)
    (GOLDEN / "index-trees").mkdir(exist_ok=True)

    configs = {
        "config": FIXTURES / "config.yaml",
        "config-title": FIXTURES / "config-title.yaml",
        "config-pagefind": FIXTURES / "config-pagefind.yaml",
        "example": ROOT / "examples" / "pagefind-index.yaml",
    }
    resolved = {k: resolved_entry(v) for k, v in configs.items()}
    (GOLDEN / "resolved-legacy.json").write_text(
        json.dumps(resolved, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print("wrote resolved-legacy.json")

    # Index trees: run current CLI (installed script == repo code, verified)
    # in an isolated cwd per run; record output tree hashes + cwd side effects.
    cwd_effects = {}
    for key in ("config", "config-title", "config-pagefind"):
        cfg_path = configs[key]
        cfg = load_config(str(cfg_path))
        out_rel = cfg["files"]["output"]  # repo-root-relative, cwd must be ROOT? use tmp cwd + copy
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="pf-golden-"))
        try:
            # Run from ROOT so relative source/output resolve as in fixtures
            env = dict(os.environ)
            result = subprocess.run(
                [sys.executable, "-m", "indexer.pagefind_indexer", "-c", str(cfg_path)],
                cwd=str(ROOT), capture_output=True, text=True, env=env,
            ) if False else subprocess.run(
                ["pagefind-indexer", "-c", str(cfg_path)],
                cwd=str(ROOT), capture_output=True, text=True, env=env,
            )
            print(key, "exit", result.returncode)
            if result.returncode != 0:
                print(result.stdout[-2000:], result.stderr[-2000:])
                raise SystemExit(f"golden run failed for {key}")
            out_dir = ROOT / out_rel
            tree = tree_hashes(out_dir)
            (GOLDEN / "index-trees" / f"{key}.json").write_text(
                json.dumps(tree, indent=2, sort_keys=True) + "\n", encoding="utf-8"
            )
            # cwd side effects: ROOT/pagefind (stray default write) ?
            stray = ROOT / "pagefind"
            cwd_effects[key] = {
                "stray_pagefind_in_cwd": stray.is_dir(),
                "stray_files": sorted(str(p.relative_to(stray)) for p in stray.rglob("*") if p.is_file()) if stray.is_dir() else [],
                "output_files": sorted(tree.keys()),
            }
            shutil.rmtree(out_dir, ignore_errors=True)
            shutil.rmtree(stray, ignore_errors=True)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    (GOLDEN / "cwd-side-effects.json").write_text(
        json.dumps(cwd_effects, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print("wrote index-trees + cwd-side-effects.json")


if __name__ == "__main__":
    main()
