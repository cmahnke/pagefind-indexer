import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { log } from "./log.js";

/**
 * Mirror of Python create_file_list() (indexer/pagefind_indexer.py:357-397).
 *
 * Python uses os.walk (top-down, filesystem order) with
 * pathlib.PurePath(relative).match(include) and .full_match(exclude).
 *
 * pathlib semantics (verified against Python 3.14) differ from minimatch:
 *   - A double-star-slash globstar pattern does NOT match a root-level
 *     file without a directory component, while a bare star pattern DOES
 *     match nested paths (PurePath.match anchors at the right).
 *   - full_match anchors at both ends; a trailing globstar directory
 *     pattern does not match the bare directory name.
 * The Python implementation is authoritative, so the matcher below
 * implements pathlib-compatible matching directly:
 *   - match(pattern): rightmost-anchored. Split path and pattern into
 *     segments; try to match the pattern's segments against a suffix of
 *     the path's segments, where the globstar segment consumes zero or
 *     more segments (but a leading globstar still requires the path to
 *     have at least one directory segment).
 *   - full_match(pattern): whole-path match with the same segment rules.
 *
 * Directory traversal here is sorted so results are deterministic across
 * platforms — Python's os.walk order depends on the filesystem, which the
 * parity tests avoid relying on by comparing sorted key sets, while main()
 * in both implementations iterates the returned object in insertion order.
 */

/** Match one path segment against one pattern segment (no `/` in either). */
function segmentMatch(patSeg: string, pathSeg: string): boolean {
  // Convert a single glob segment to a RegExp: * ? [seq] [!seq]
  let re = "^";
  for (let i = 0; i < patSeg.length; i++) {
    const c = patSeg[i]!;
    if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      // character class
      let j = i + 1;
      let neg = false;
      if (patSeg[j] === "!" || patSeg[j] === "^") {
        neg = true;
        j++;
      }
      let cls = "";
      if (patSeg[j] === "]") {
        cls += "\\]";
        j++;
      }
      while (j < patSeg.length && patSeg[j] !== "]") {
        const ch = patSeg[j]!;
        cls += ch === "\\" ? "\\\\" : ch;
        j++;
      }
      if (j >= patSeg.length) {
        re += "\\[";
      } else {
        re += "[" + (neg ? "^" : "") + cls + "]";
        i = j;
      }
    } else if (c === "\\") {
      const nextCh = patSeg[++i];
      re += nextCh !== undefined ? escapeRegExp(nextCh) : "\\\\";
    } else {
      re += escapeRegExp(c);
    }
  }
  re += "$";
  return new RegExp(re).test(pathSeg);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Recursive segment matcher; `**` matches zero or more whole segments. */
function segmentsMatch(pat: string[], path: string[], anchoredLeft: boolean): boolean {
  // Recursive with memoisation on (pi, si).
  const memo = new Map<string, boolean>();
  const matchFrom = (pi: number, si: number): boolean => {
    const key = pi + "," + si;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let result: boolean;
    if (pi === pat.length) {
      result = si === path.length;
    } else if (pat[pi] === "**") {
      if (pi === pat.length - 1) {
        // Trailing globstar (e.g. "tags/**"): Python requires at least one
        // remaining segment — `tags` alone does not full-match `tags/**`.
        result = si < path.length;
      } else {
        result =
          matchFrom(pi + 1, si) || (si < path.length && matchFrom(pi, si + 1));
      }
    } else if (si >= path.length) {
      result = false;
    } else {
      result =
        segmentMatch(pat[pi]!, path[si]!) && matchFrom(pi + 1, si + 1);
    }
    memo.set(key, result);
    return result;
  };
  if (anchoredLeft) {
    return matchFrom(0, 0);
  }
  // Rightmost-anchored (PurePath.match): the pattern may match a suffix of
  // the path. Try every start position for the pattern's first segment.
  for (let start = 0; start <= path.length; start++) {
    if (matchFrom(0, start)) return true;
  }
  return false;
}

/**
 * pathlib.PurePath(path).match(pattern): rightmost-anchored (Python: "If the
 * pattern is relative, matching is done from the right").
 *
 * Empirically (Python 3.14), match is NOT full-match with a free left
 * anchor: the globstar counts as exactly one path segment, and the pattern
 * must match a suffix whose segment count equals the pattern's segment
 * count. A lone globstar pattern matches everything.
 */
export function purePathMatch(path: string, pattern: string): boolean {
  const pathSegs = path.split("/").filter((s) => s !== "" && s !== ".");
  const patSegs = pattern.split("/").filter((s) => s !== "");
  if (patSegs.length === 1 && patSegs[0] === "**") return true;
  if (patSegs.length > pathSegs.length) return false;
  const suffix = pathSegs.slice(pathSegs.length - patSegs.length);
  for (let i = 0; i < patSegs.length; i++) {
    if (patSegs[i] === "**") continue; // exactly one segment in match()
    if (!segmentMatch(patSegs[i]!, suffix[i]!)) return false;
  }
  return true;
}

/** pathlib.PurePath(path).full_match(pattern): anchored at both ends. */
export function purePathFullMatch(path: string, pattern: string): boolean {
  const pathSegs = path.split("/").filter((s) => s !== "" && s !== ".");
  const patSegs = pattern.split("/").filter((s) => s !== "");
  return segmentsMatch(patSegs, pathSegs, true);
}
export function createFileList(
  sourceDir: string,
  include: string[],
  exclude: string[] | null = null,
  ignore: string | string[] | null = null,
): Record<string, string> {
  const patterns: RegExp[] = [];
  if (ignore !== null) {
    const list = typeof ignore === "string" ? [ignore] : ignore;
    for (const i of list) {
      patterns.push(new RegExp(i));
    }
  }

  const indexFiles: Record<string, string> = {};

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    // Python os.walk yields files in arbitrary (os.scandir) order within a
    // directory; sorting gives a stable, reproducible order in both impls'
    // tests (they compare sorted keys).
    for (const file of entries) {
      const filepath = join(dir, file);
      let st;
      try {
        st = statSync(filepath);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(filepath);
        continue;
      }
      if (!st.isFile()) continue;
      let index = false;
      const relativePath = relative(sourceDir, filepath).split("\\").join("/");
      for (const incl of include) {
        if (purePathMatch(relativePath, incl)) {
          index = true;
          break;
        }
      }
      if (!index) continue;
      if (exclude !== null) {
        for (const excl of exclude) {
          if (purePathFullMatch(relativePath, excl)) {
            log.debug(`Excluding ${relativePath} (Pattern '${excl}')`);
            index = false;
            break;
          }
        }
      }
      if (!index) continue;
      if (patterns.length > 0) {
        const contents = readFileSync(filepath, "utf-8");
        for (const pattern of patterns) {
          if (pattern.test(contents)) {
            log.debug(`Excluding ${relativePath} based on content ${pattern.source}`);
            index = false;
            break;
          }
        }
      }
      if (index) {
        log.debug(`Including ${relativePath}`);
        indexFiles[relativePath] = filepath;
      }
    }
  };

  walk(sourceDir);
  return indexFiles;
}
