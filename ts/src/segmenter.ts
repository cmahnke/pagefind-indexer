import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join, basename, relative, sep } from "node:path";
import { XMLParser } from "fast-xml-parser";
import * as cheerio from "cheerio";
import { load as loadYaml } from "js-yaml";
import type { FacetStats } from "./facets.js";
import { log } from "./log.js";

/**
 * Mirror of indexer/segmenter.py: generic XML/HTML segmentation driven by
 * a mapping document (schema + per-format XPath/CSS bindings + entities).
 * Produces canonical canvas/line/word records and staging HTML pages that
 * feed the existing Page pipeline on the fly (no intermediate files).
 *
 * Divergence note (cf. preprocessor.ts): fast-xml-parser drops mixed-
 * content ordering, so element text is own-text + children text rather
 * than exact document order; the mapping patterns used here only rely on
 * element/attribute structure and leaf text.
 */

export interface SegNode {
  tag: string;
  attrs: Record<string, string>;
  children: SegNode[];
  ownText: string;
  parent: SegNode | null;
}

export interface SegWord {
  id: string;
  text: string;
  region: string;
  bbox: [number, number, number, number] | null;
  subtype: string;
  native_id: string;
}

export interface SegLine {
  line_id: string;
  para_id: string;
  text: string;
  region: string;
  bbox: [number, number, number, number] | null;
  native_id: string;
  words: SegWord[];
}

export interface ParsedDocument {
  stem: string;
  /** Document identity (entry-relative path sans extension; filename stem fallback). */
  doc?: string;
  format: string;
  img_w: number;
  img_h: number;
  source_file: string;
  lines: SegLine[];
  _root: SegNode;
}

export interface NormalizedSource {
  dir: string;
  mapping: string | null;
  records: boolean;
  exclude: string[];
}

const XML_ID = "{http://www.w3.org/XML/1998/namespace}id";
const SOURCE_SUFFIXES = new Set([".xml", ".html", ".htm", ".hocr"]);

export function defaultMapping(): Record<string, unknown> {
  return {
    schema: {
      canvas: ["id", "width", "height"],
      line: ["id", "text", "bbox", "paraId"],
      word: ["id", "text", "bbox", "lineId"],
    },
    precedence: ["tei", "page", "alto", "hocr"],
    formats: {
      tei: {
        detect: { root: "TEI" },
        canvas: {
          xpath: "//*[local-name()='facsimile']/*[local-name()='surface']",
          width: "@lrx",
          height: "@lry",
          stem: "graphic/@url|@xml:id",
        },
        line: {
          xpath: ".//*[local-name()='zone'][@type='line']",
          id: "@xml:id",
          points: "@points",
          text: "join-words",
        },
        word: {
          xpath: ".//*[local-name()='zone'][@type='word']",
          id: "@xml:id",
          points: "@points",
          text: { facsLookup: true },
        },
        bodyWord: { xpath: ".//*[local-name()='w']", facsAttr: "facs" },
        paragraph: { source: "bodyWords", path: ["p"] },
      },
      page: {
        detect: { root: "PcGts" },
        canvas: { xpath: "//*[local-name()='Page']", width: "@imageWidth", height: "@imageHeight", stem: "@imageFilename" },
        line: {
          xpath: ".//*[local-name()='TextLine']",
          id: "@id",
          points: "Coords/@points",
          text: "TextEquiv/Unicode|Unicode",
        },
        word: {
          xpath: ".//*[local-name()='Word']",
          id: "@id",
          points: "Coords/@points",
          text: "TextEquiv/Unicode|Unicode",
        },
        paragraph: { ancestor: "TextRegion" },
      },
      alto: {
        detect: { root: "alto" },
        canvas: { xpath: "//*[local-name()='Page']", width: "@WIDTH", height: "@HEIGHT", stem: "@ID" },
        line: {
          xpath: ".//*[local-name()='TextLine']",
          id: "@ID",
          points: { geometryAttrs: { x: "HPOS", y: "VPOS", w: "WIDTH", h: "HEIGHT" } },
          text: "join-words",
        },
        word: {
          xpath: ".//*[local-name()='String']",
          id: "@ID",
          points: { geometryAttrs: { x: "HPOS", y: "VPOS", w: "WIDTH", h: "HEIGHT" } },
          text: "@CONTENT",
        },
        paragraph: { ancestor: "TextBlock" },
      },
      hocr: {
        detect: { class: "ocr_page" },
        canvas: { css: ".ocr_page", bboxTitle: true, stem: "@id" },
        line: { css: ".ocr_line", id: "@id", bboxTitle: true, text: "join-words" },
        word: { css: ".ocrx_word", id: "@id", bboxTitle: true, text: "self" },
        paragraph: { ancestorClass: "ocr_par" },
      },
    },
    entities: {
      persName: "person",
      placeName: "place",
      settlement: "place",
      orgName: "org",
      date: { key: "date", whenAttr: "when" },
    },
    stem: { stripPrefixRegex: "^\\d+_", stripSuffixes: [".alto"] },
  };
}

export function loadIndexMapping(path?: string): Record<string, unknown> {
  if (!path) return defaultMapping();
  const doc = loadYaml(readFileSync(path, "utf-8")) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object" || !("formats" in doc) || !("schema" in doc)) {
    throw new Error(`${path}: mapping must define 'schema:' and 'formats:' sections`);
  }
  const formats = doc["formats"] as Record<string, unknown>;
  for (const [name, fspec] of Object.entries(formats)) {
    const detect = ((fspec as Record<string, unknown>)?.["detect"] ?? {}) as Record<string, unknown>;
    const kinds = ["root", "class", "xpath"].filter((k) => k in detect);
    if (kinds.length !== 1) {
      throw new Error(
        `${path}: format '${name}' must declare exactly one detect condition (root|class|xpath), got ${JSON.stringify(Object.keys(detect).sort())}`,
      );
    }
  }
  return doc;
}

export function formatPrecedence(mapping: Record<string, unknown>): string[] {
  const p = mapping["precedence"];
  return Array.isArray(p) ? (p as string[]) : ["tei", "page", "alto", "hocr"];
}

export function stemOf(filepath: string, mapping?: Record<string, unknown>): string {
  let stem = basename(filepath);
  const dot = stem.lastIndexOf(".");
  if (dot > 0) stem = stem.slice(0, dot);
  const patterns = ((mapping ?? {})["stem"] ?? {}) as Record<string, unknown>;
  const rx = patterns["stripPrefixRegex"];
  if (typeof rx === "string" && rx) stem = stem.replace(new RegExp(rx), "");
  for (const suffix of (patterns["stripSuffixes"] as string[] | undefined) ?? []) {
    if (stem.endsWith(suffix)) stem = stem.slice(0, stem.length - suffix.length);
  }
  return stem;
}

// ---------------------------------------------------------------- tree utils

function localName(tag: string): string {
  return tag.includes("}") ? tag.split("}").pop() ?? "" : tag;
}

function getAttr(el: SegNode, name: string): string | undefined {
  if (name === "xml:id") return el.attrs[XML_ID] ?? el.attrs["xml:id"] ?? el.attrs["id"];
  return el.attrs[name];
}

function childrenOf(el: SegNode, name: string): SegNode[] {
  return el.children.filter((c) => c.tag === name);
}

function allDescendants(el: SegNode): SegNode[] {
  const out: SegNode[] = [];
  const walk = (n: SegNode): void => {
    for (const c of n.children) { out.push(c); walk(c); }
  };
  walk(el);
  return out;
}

function descendantsOf(el: SegNode, name: string): SegNode[] {
  const out: SegNode[] = [];
  const walk = (n: SegNode): void => {
    for (const c of n.children) {
      if (c.tag === name) out.push(c);
      walk(c);
    }
  };
  walk(el);
  return out;
}

export function textContent(el: SegNode): string {
  return el.ownText + el.children.map(textContent).join("");
}

// XPath subset: segments separated by '/', each a tag test
// *[local-name()='X'] or plain name, optional [@attr='v'] and [n].
const SEG_RE =
  /^(?:\/\/|\/|\.\/\/)?(?:\*\[(?:local-name\(\)\s*=\s*)?'([^']+)'\]|([A-Za-z_][\w:.-]*))(?:\[@([^=\]]+)='([^']*)'\])?(?:\[(\d+)\])?$/;

function parseSegment(seg: string): { tag: string; attr: string | null; aval: string | null; idx: number | null } {
  const m = SEG_RE.exec(seg);
  if (!m) throw new Error(`unsupported xpath segment: ${seg}`);
  return { tag: m[1] ?? m[2]!, attr: m[3] ?? null, aval: m[4] ?? null, idx: m[5] ? Number(m[5]) : null };
}

export function xpathSelect(context: SegNode, expr: string): SegNode[] {
  const trimmed = expr.trim();
  const descendantStart = trimmed.startsWith("//") || trimmed.startsWith(".//");
  const parts = trimmed.split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) return [];
  let current: SegNode[] = [context];
  parts.forEach((part, pi) => {
    const { tag, attr, aval, idx } = parseSegment(part);
    let nxt: SegNode[] = [];
    for (const node of current) {
      let pool = pi === 0 && descendantStart ? descendantsOf(node, tag) : childrenOf(node, tag);
      if (attr) pool = pool.filter((e) => getAttr(e, attr.replace(/^@/, "")) === aval);
      nxt.push(...pool);
    }
    if (idx !== null) nxt = idx >= 1 && idx <= nxt.length ? [nxt[idx - 1]!] : [];
    current = nxt;
  });
  return current;
}

function cssSelectSimple(context: SegNode, selector: string): SegNode[] {
  let current: SegNode[] = [context];
  for (const step of selector.split(/\s+/).filter(Boolean)) {
    const parts = step.split(".");
    const tag = parts[0] ? parts[0] : null;
    const classes = parts.slice(1).filter(Boolean);
    const nxt: SegNode[] = [];
    for (const node of current) {
      const pool = allDescendants(node);
      for (const e of pool) {
        if (tag && e.tag !== tag) continue;
        const toks = (e.attrs["class"] ?? "").split(/\s+/).filter(Boolean);
        if (!classes.every((c) => toks.includes(c))) continue;
        nxt.push(e);
      }
    }
    current = nxt;
  }
  return current;
}

function select(context: SegNode, spec: Record<string, unknown>): SegNode[] {
  if ("css" in spec) return cssSelectSimple(context, String(spec["css"]));
  return xpathSelect(context, String(spec["xpath"]));
}

function first(context: SegNode, spec: Record<string, unknown>): SegNode | null {
  const found = select(context, spec);
  return found[0] ?? null;
}

function childPathText(elem: SegNode, pathSpec: string): string {
  if (!pathSpec) return "";
  let current: SegNode[] = [elem];
  for (const step of pathSpec.split("/")) {
    const nxt: SegNode[] = [];
    for (const node of current) nxt.push(...childrenOf(node, step));
    current = nxt;
    if (!current.length) return "";
  }
  return textContent(current[0]!).trim();
}

function extractText(elem: SegNode, spec: unknown, facsMap: Map<string, string>, elemId: string): string {
  if (spec !== null && typeof spec === "object" && (spec as Record<string, unknown>)["facsLookup"]) {
    return facsMap.get(elemId) ?? "";
  }
  if (typeof spec !== "string") return "";
  if (spec === "self") return textContent(elem).split(/\s+/).filter(Boolean).join(" ");
  if (spec.startsWith("@")) return (getAttr(elem, spec.slice(1)) ?? "").trim();
  for (const altRaw of spec.split("|")) {
    const alt = altRaw.trim();
    let text: string;
    if (alt.startsWith("@")) {
      text = (getAttr(elem, alt.slice(1)) ?? "").trim();
    } else if (alt.includes("/@")) {
      const slash = alt.lastIndexOf("/");
      const parentSpec = alt.slice(0, slash);
      const attr = alt.slice(slash + 1).replace(/^@/, "");
      const steps = parentSpec.split("/").filter((s) => s && s !== ".");
      let cur: SegNode | null = elem;
      for (const step of steps) {
        const found = childrenOf(cur, step);
        cur = found[0] ?? null;
        if (!cur) break;
      }
      text = cur ? (getAttr(cur, attr) ?? "").trim() : "";
    } else {
      text = childPathText(elem, alt);
    }
    if (text) return text.split(/\s+/).filter(Boolean).join(" ");
  }
  return "";
}

export function polygonBbox(points: string | null | undefined): [number, number, number, number] | null {
  if (!points) return null;
  const nums = (points.match(/-?\d+/g) ?? []).map(Number);
  if (nums.length < 4) return null;
  const xs = nums.filter((_, i) => i % 2 === 0);
  const ys = nums.filter((_, i) => i % 2 === 1);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  return [x0, y0, x1 - x0, y1 - y0];
}

function extractPoints(elem: SegNode, spec: unknown): [number, number, number, number] | null {
  if (spec === null || spec === undefined) return null;
  if (typeof spec === "object") {
    const g = (spec as Record<string, unknown>)["geometryAttrs"] as Record<string, string> | undefined;
    if (g) {
      const vals = [g["x"], g["y"], g["w"], g["h"]].map((a) => {
        const v = elem.attrs[a!];
        const n = v === undefined ? NaN : Number(v);
        return Number.isFinite(n) ? n : null;
      });
      if (vals.some((v) => v === null)) return null;
      return vals as [number, number, number, number];
    }
    return null;
  }
  if (typeof spec === "string" && spec.startsWith("@")) return polygonBbox(getAttr(elem, spec.slice(1)));
  if (typeof spec === "string" && spec.includes("/")) {
    const slash = spec.lastIndexOf("/");
    const parentSpec = spec.slice(0, slash);
    const attr = spec.slice(slash + 1).replace(/^@/, "");
    const child = first(elem, { xpath: `./*[local-name()='${parentSpec}']` });
    return child ? polygonBbox(getAttr(child, attr)) : null;
  }
  return null;
}

const TITLERE = /bbox\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/;

function titleBbox(elem: SegNode): [number, number, number, number] | null {
  const m = TITLERE.exec(elem.attrs["title"] ?? "");
  if (!m) return null;
  const [x0, y0, x1, y1] = m.slice(1).map(Number);
  return [x0!, y0!, Math.max(0, x1! - x0!), Math.max(0, y1! - y0!)];
}

function regionStr(b: [number, number, number, number] | null): string {
  return b ? b.join(",") : "";
}

// ---------------------------------------------------------------- tree loading

function segFromFxValue(tag: string, value: unknown, parent: SegNode | null): SegNode {
  const node: SegNode = { tag, attrs: {}, children: [], ownText: "", parent };
  if (value === null || value === undefined) return node;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    node.ownText = String(value);
    return node;
  }
  if (Array.isArray(value)) {
    // Should not occur (arrays handled by caller); keep first.
    return segFromFxValue(tag, value[0], parent);
  }
  const obj = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith("@_")) {
      node.attrs[k.slice(2)] = String(v);
    } else if (k === "#text") {
      node.ownText += String(v);
    } else if (k === "__proto__") {
      continue;
    } else {
      const childTag = localName(k);
      for (const cv of Array.isArray(v) ? v : [v]) {
        node.children.push(segFromFxValue(childTag, cv, node));
      }
    }
  }
  return node;
}

function segFromCheerio(tag: string, el: unknown, parent: SegNode | null): SegNode {
  // domhandler Element shape
  const anyEl = el as { tagName?: string; attribs?: Record<string, string>; children?: unknown[]; type?: string; data?: string };
  const node: SegNode = { tag, attrs: { ...(anyEl.attribs ?? {}) }, children: [], ownText: "", parent };
  for (const child of anyEl.children ?? []) {
    const c = child as { type?: string; data?: string; tagName?: string };
    if (c.type === "text") node.ownText += c.data ?? "";
    else if (c.tagName) node.children.push(segFromCheerio(c.tagName.toLowerCase(), c, node));
  }
  return node;
}

export function loadTree(raw: string): SegNode {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    parseTagValue: false,
    parseAttributeValue: false,
  });
  try {
    const parsed = parser.parse(raw) as Record<string, unknown>;
    const rootKey = Object.keys(parsed).find((k) => k !== "?xml" && !k.startsWith("?"));
    if (rootKey && localName(rootKey) !== "html") {
      return segFromFxValue(localName(rootKey), parsed[rootKey], null);
    }
  } catch { /* fall through to HTML parsing */ }
  const $ = cheerio.load(raw, { xml: false });
  const htmlEl = $("html").get(0);
  const rootEl = htmlEl ?? $.root().children().get(0);
  if (!rootEl) throw new Error("could not parse document");
  return segFromCheerio(rootEl.tagName?.toLowerCase() ?? "html", rootEl, null);
}

function hasClass(tree: SegNode, cls: string): boolean {
  const all: SegNode[] = [tree, ...allDescendants(tree)];
  return all.some((e) => (e.attrs["class"] ?? "").split(/\s+/).includes(cls));
}

function matchesDetect(tree: SegNode, detect: Record<string, unknown>): boolean {
  if ("root" in detect) return tree.tag === detect["root"];
  if ("class" in detect) {
    try { return hasClass(tree, String(detect["class"])); } catch { return false; }
  }
  if ("xpath" in detect) {
    try { return xpathSelect(tree, String(detect["xpath"])).length > 0; } catch { return false; }
  }
  return false;
}

function detectOnTree(tree: SegNode, mapping: Record<string, unknown>): string | null {
  const formats = (mapping["formats"] ?? {}) as Record<string, unknown>;
  for (const fmt of formatPrecedence(mapping)) {
    const fspec = formats[fmt] as Record<string, unknown> | undefined;
    if (fspec && matchesDetect(tree, (fspec["detect"] ?? {}) as Record<string, unknown>)) return fmt;
  }
  return null;
}

export function detectFormat(filepath: string, mapping?: Record<string, unknown>): string | null {
  const m = mapping ?? loadIndexMapping();
  try {
    return detectOnTree(loadTree(readFileSync(filepath, "utf-8")), m);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- parsing

type Spec = Record<string, unknown>;

function specOf(formatSpec: Spec, key: string): Spec {
  return ((formatSpec[key] ?? {}) as Spec);
}

function normalizeCanvasStem(value: string, mapping: Record<string, unknown>): string {
  let stem: string = value.trim().split(/[/\\]/).pop() ?? "";
  const dot: number = stem.lastIndexOf(".");
  if (dot > 0) stem = stem.slice(0, dot);
  const patterns = ((mapping["stem"] ?? {}) as Record<string, unknown>);
  const rx = patterns["stripPrefixRegex"];
  if (typeof rx === "string" && rx) stem = stem.replace(new RegExp(rx), "");
  for (const suffix of (patterns["stripSuffixes"] as string[] | undefined) ?? []) {
    if (stem.endsWith(suffix)) stem = stem.slice(0, stem.length - suffix.length);
  }
  return stem;
}

function facsBodyRoot(doc: SegNode, canvasEl: SegNode, spec: Spec): SegNode {
  const paraSpec = specOf(spec, "paragraph");
  if (paraSpec["source"] !== "bodyWords") return doc;
  const surfId = getAttr(canvasEl, "xml:id") ?? "";
  if (!surfId) return doc;
  const paraPath = (paraSpec["path"] as string[] | undefined) ?? [];
  const paraTag = paraPath.length ? paraPath[paraPath.length - 1]! : "p";
  for (const desc of descendantsOf(doc, paraTag)) {
    let el: SegNode | null = desc;
    while (el) {
      const facs = (getAttr(el, "facs") ?? "").replace(/^#/, "");
      if (facs === surfId) return el;
      el = el.parent;
    }
  }
  return doc;
}

/** Parse one source file into one canonical record per canvas element,
 *  in document order. Single-canvas files keep the filename stem;
 *  multi-canvas files require determinable, unique canvas stems. */
export function parseDocuments(filepath: string, mapping?: Record<string, unknown>): ParsedDocument[] {
  const m = mapping ?? loadIndexMapping();
  let doc: SegNode;
  try {
    doc = loadTree(readFileSync(filepath, "utf-8"));
  } catch {
    throw new Error(`${filepath}: unrecognised index source format`);
  }
  const fmt = detectOnTree(doc, m);
  const formats = (m["formats"] ?? {}) as Record<string, unknown>;
  if (!fmt || !(fmt in formats)) {
    throw new Error(`${filepath}: unrecognised index source format`);
  }
  const spec = formats[fmt] as Spec;
  const fileStem = stemOf(filepath, m);
  const canvasSpec = specOf(spec, "canvas");
  const canvasEls = select(doc, canvasSpec);
  if (!canvasEls.length) throw new Error(`${filepath}: canvas element not found for format ${fmt}`);

  const documents: ParsedDocument[] = [];
  const seenStems = new Set<string>();
  canvasEls.forEach((canvasEl, canvasIdx0) => {
    const canvasIdx = canvasIdx0 + 1;
    let imgW = 0, imgH = 0;
    if (canvasSpec["bboxTitle"]) {
      const cb = titleBbox(canvasEl);
      if (cb) { imgW = cb[0] + cb[2]; imgH = cb[1] + cb[3]; }
    } else {
      imgW = Number(canvasEl.attrs[String(canvasSpec["width"]).replace(/^@/, "")] || 0);
      imgH = Number(canvasEl.attrs[String(canvasSpec["height"]).replace(/^@/, "")] || 0);
    }
    if (!(imgW > 0) || !(imgH > 0)) {
      throw new Error(`${filepath}: invalid canvas size ${imgW}x${imgH}`);
    }

    let stem: string;
    if (canvasEls.length === 1) {
      stem = fileStem;
    } else {
      const stemSpec = canvasSpec["stem"];
      const rawStem = typeof stemSpec === "string" ? extractText(canvasEl, stemSpec, new Map(), "") : "";
      stem = rawStem ? normalizeCanvasStem(rawStem, m) : "";
      if (!stem) throw new Error(`${filepath}: canvas ${canvasIdx} has no determinable stem (set canvas.stem in the mapping)`);
    }
    if (seenStems.has(stem)) throw new Error(`${filepath}: duplicate canvas stem ${JSON.stringify(stem)}`);
    seenStems.add(stem);
    const bodyRoot: SegNode = canvasEls.length === 1 ? doc : facsBodyRoot(doc, canvasEl, spec);

    const lineEls = select(canvasEl, specOf(spec, "line"));
    const wordElsOf = (lineEl: SegNode): SegNode[] => select(lineEl, specOf(spec, "word"));

    const facsMap = new Map<string, string>();
    const wordTextSpec = specOf(spec, "word")["text"];
    if (wordTextSpec !== null && typeof wordTextSpec === "object" && (wordTextSpec as Spec)["facsLookup"]) {
      const bw = specOf(spec, "bodyWord");
      for (const w of select(doc, bw)) {
        const facs = (getAttr(w, (typeof bw["facsAttr"] === "string" ? bw["facsAttr"] : "facs")) || "").replace(/^#/, "");
        const text = textContent(w).trim();
        if (facs && text) facsMap.set(facs, text);
      }
    }

    const paraSpec = specOf(spec, "paragraph");
    const facsPara = new Map<string, string>();
    if (paraSpec["source"] === "bodyWords") {
      const bw = specOf(spec, "bodyWord");
      const paraPath = paraSpec["path"] as string[];
      const paraTag = paraPath[paraPath.length - 1]!;
      let paraCounter = 0;
      for (const pEl of descendantsOf(bodyRoot, paraTag)) {
        const facsList: string[] = [];
        for (const desc of [pEl, ...allDescendants(pEl)]) {
          if (desc.tag === "w") {
            const f = (getAttr(desc, (typeof bw["facsAttr"] === "string" ? bw["facsAttr"] : "facs")) || "").replace(/^#/, "");
            if (f) facsList.push(f);
          }
        }
        if (!facsList.length) continue;
        paraCounter += 1;
        const pid = getAttr(pEl, "xml:id") || `${stem}-para${String(paraCounter).padStart(3, "0")}`;
        for (const f of facsList) facsPara.set(f, pid);
      }
    }
    const containerPara = new Map<SegNode, string>();
    const ancestorTag = paraSpec["ancestor"] as string | undefined;
    const ancestorClass = paraSpec["ancestorClass"] as string | undefined;
    if (ancestorTag || ancestorClass) {
      const containers = ancestorClass
        ? cssSelectSimple(canvasEl, `.${ancestorClass}`)
        : descendantsOf(canvasEl, ancestorTag!);
      containers.forEach((cel, i) => {
        const native = getAttr(cel, "xml:id") || cel.attrs["id"] || cel.attrs["ID"] || "";
        containerPara.set(cel, native || `${stem}-para${String(i + 1).padStart(3, "0")}`);
      });
    }

    const paraOf = (lineEl: SegNode, lineWords: SegWord[], lineIdx: number): string => {
      if (paraSpec["source"] === "bodyWords") {
        for (const w of lineWords) {
          const hit = facsPara.get(w.id);
          if (hit) return hit;
        }
        return `${stem}-solo${String(lineIdx).padStart(3, "0")}`;
      }
      if (!ancestorTag && !ancestorClass) return `${stem}-solo${String(lineIdx).padStart(3, "0")}`;
      let el: SegNode | null = lineEl.parent;
      while (el) {
        const hit = ancestorTag ? el.tag === ancestorTag : (el.attrs["class"] ?? "").split(/\s+/).includes(ancestorClass!);
        if (hit) return containerPara.get(el) ?? `${stem}-solo${String(lineIdx).padStart(3, "0")}`;
        el = el.parent;
      }
      return `${stem}-solo${String(lineIdx).padStart(3, "0")}`;
    };

    const lines: SegLine[] = [];
    const seenIds = new Set<string>();
    let wordCounter = 0;
    lineEls.forEach((lineEl, li) => {
      const lineIdx = li + 1;
      const nativeLineId = getAttr(lineEl, (typeof specOf(spec, "line")["id"] === "string" ? specOf(spec, "line")["id"] as string : "@id").replace(/^@/, "")) || "";
      const lineId = nativeLineId || `${stem}-l${String(lineIdx).padStart(3, "0")}`;
      if (seenIds.has(lineId)) throw new Error(`${filepath}: duplicate line id ${lineId}`);
      seenIds.add(lineId);

      const words: SegWord[] = [];
      for (const wordEl of wordElsOf(lineEl)) {
        wordCounter += 1;
        const nativeWid = getAttr(wordEl, (typeof specOf(spec, "word")["id"] === "string" ? specOf(spec, "word")["id"] as string : "@id").replace(/^@/, "")) || "";
        const wid = nativeWid || `${stem}-w${String(wordCounter).padStart(4, "0")}`;
        if (seenIds.has(wid)) throw new Error(`${filepath}: duplicate word id ${wid}`);
        seenIds.add(wid);
        const wb = specOf(spec, "word")["bboxTitle"] ? titleBbox(wordEl) : extractPoints(wordEl, specOf(spec, "word")["points"]);
        words.push({
          id: wid,
          text: extractText(wordEl, specOf(spec, "word")["text"], facsMap, wid),
          region: regionStr(wb),
          bbox: wb,
          subtype: wordEl.attrs["subtype"] ?? "",
          native_id: nativeWid,
        });
      }

      const lineTextSpec = specOf(spec, "line")["text"] ?? "join-words";
      let text: string;
      if (lineTextSpec === "join-words") {
        text = words.filter((w) => w.text).map((w) => w.text).join(" ");
      } else {
        text = extractText(lineEl, lineTextSpec, facsMap, lineId);
        if (!text) text = words.filter((w) => w.text).map((w) => w.text).join(" ");
      }
      if (!text) return;

      let lb: [number, number, number, number] | null;
      if (specOf(spec, "line")["bboxTitle"]) lb = titleBbox(lineEl);
      else lb = extractPoints(lineEl, specOf(spec, "line")["points"]);
      if (lb === null && words.length) {
        const boxes = words.map((w) => w.bbox).filter((b): b is [number, number, number, number] => b !== null);
        if (boxes.length) {
          const x0 = Math.min(...boxes.map((b) => b[0])), y0 = Math.min(...boxes.map((b) => b[1]));
          const x1 = Math.max(...boxes.map((b) => b[0] + b[2])), y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
          lb = [x0, y0, x1 - x0, y1 - y0];
        }
      }

      lines.push({
        line_id: lineId,
        para_id: paraOf(lineEl, words, lineIdx),
        text,
        region: regionStr(lb),
        bbox: lb,
        native_id: nativeLineId,
        words,
      });
    });

    documents.push({
      stem,
      doc: fileStem,
      format: fmt,
      img_w: imgW,
      img_h: imgH,
      source_file: basename(filepath),
      lines,
      _root: bodyRoot,
    });
  });
  return documents;
}

/** Parse one source file into its first canvas record (back-compat). */
export function parseDocument(filepath: string, mapping?: Record<string, unknown>): ParsedDocument {
  return parseDocuments(filepath, mapping)[0]!;
}

export function recordsSidecar(parsed: ParsedDocument): Record<string, unknown> {
  return {
    canvas: { id: parsed.stem, width: parsed.img_w, height: parsed.img_h },
    source: { format: parsed.format, file: parsed.source_file, doc: parsed.doc ?? parsed.stem },
    lines: parsed.lines.map((line) => ({
      id: line.line_id,
      paraId: line.para_id,
      text: line.text,
      bbox: line.bbox ? [...line.bbox] : null,
      source: { nativeId: line.native_id },
      words: line.words.map((w) => ({
        id: w.id,
        text: w.text,
        bbox: w.bbox ? [...w.bbox] : null,
        source: { nativeId: w.native_id },
      })),
    })),
  };
}

// ---------------------------------------------------------------- rendering

export interface RenderRecord {
  stem: string;
  canvas: string;
  para_id: string;
  line_id: string;
  is_para?: boolean;
  line_ids?: string[];
  text: string;
  region: string;
  img_w: number;
  img_h: number;
  word_ids: string[];
  wordxywh: string;
  wordtexts: string;
  facets: Record<string, string[]>;
  /** 1-based page number within its document. */
  page?: number;
  /** Document identity (meta + `doc` filter). */
  doc?: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string): string => esc(s).replace(/"/g, "&quot;");

export function lineRecords(
  parsed: ParsedDocument,
  facetLines: Array<Record<string, Set<string>>>,
  page?: number | null,
  doc?: string | null,
): RenderRecord[] {
  return parsed.lines.map((line, i) => {
    const words = line.words.filter((w) => w.text);
    const facets = facetLines[i] ?? {};
    const facetObj: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(facets)) facetObj[k] = [...v].sort();
    const rec: RenderRecord = {
      stem: parsed.stem,
      canvas: parsed.stem,
      para_id: line.para_id,
      line_id: line.line_id,
      text: line.text,
      region: line.region,
      img_w: parsed.img_w,
      img_h: parsed.img_h,
      word_ids: words.map((w) => w.id),
      wordxywh: words.every((w) => w.region) ? words.map((w) => w.region).join(";") : "",
      wordtexts: words.map((w) => w.text.replace(/\|/g, " ")).join("|"),
      facets: facetObj,
    };
    if (page !== null && page !== undefined) rec.page = page;
    if (doc !== null && doc !== undefined) rec.doc = doc;
    return rec;
  });
}

export function paraRecords(recs: RenderRecord[]): RenderRecord[] {
  const groups = new Map<string, RenderRecord[]>();
  for (const rec of recs) {
    const arr = groups.get(rec.para_id) ?? [];
    arr.push(rec);
    groups.set(rec.para_id, arr);
  }
  const out: RenderRecord[] = [];
  for (const [paraId, grecs] of groups) {
    if (grecs.length < 2) continue;
    const boxes = grecs.filter((r) => r.region).map((r) => r.region.split(",").map(Number) as [number, number, number, number]);
    let region = "";
    if (boxes.length) {
      const x0 = Math.min(...boxes.map((b) => b[0])), y0 = Math.min(...boxes.map((b) => b[1]));
      const x1 = Math.max(...boxes.map((b) => b[0] + b[2])), y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
      region = `${x0},${y0},${x1 - x0},${y1 - y0}`;
    }
    let text = grecs[0]!.text;
    for (const r of grecs.slice(1)) {
      text = text.endsWith("-") ? text.slice(0, -1) + r.text : `${text} ${r.text}`;
    }
    const facets: Record<string, Set<string>> = {};
    for (const r of grecs) {
      for (const [k, vals] of Object.entries(r.facets)) {
        facets[k] ??= new Set();
        for (const v of vals) facets[k].add(v);
      }
    }
    const facetObj: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(facets)) facetObj[k] = [...v].sort();
    const paraRec: RenderRecord = {
      stem: grecs[0]!.stem,
      canvas: grecs[0]!.canvas,
      para_id: paraId,
      line_id: paraId,
      is_para: true,
      line_ids: grecs.map((r) => r.line_id),
      text,
      region,
      img_w: grecs[0]!.img_w,
      img_h: grecs[0]!.img_h,
      word_ids: grecs.flatMap((r) => r.word_ids),
      wordxywh: grecs.every((r) => r.wordxywh) ? grecs.map((r) => r.wordxywh).join(";") : "",
      wordtexts: grecs.flatMap((r) => r.wordtexts.split("|").filter(Boolean)).join("|"),
      facets: facetObj,
    };
    if (grecs[0]!.page !== undefined) paraRec.page = grecs[0]!.page;
    if (grecs[0]!.doc !== undefined) paraRec.doc = grecs[0]!.doc;
    out.push(paraRec);
  }
  return out;
}

export function renderHtml(rec: RenderRecord): string {
  const filterSpans = Object.entries(rec.facets)
    .flatMap(([key, values]) => values.map((v) => `  <span data-pagefind-filter="${key}" hidden>${esc(v)}</span>`))
    .join("\n");
  const docSpans = rec.doc !== undefined
    ? `  <span data-pagefind-meta="doc:${escAttr(rec.doc)}"></span>\n  <span data-pagefind-filter="doc" hidden>${esc(rec.doc)}</span>\n`
    : "";
  const paraSpans = rec.is_para
    ? `  <span data-pagefind-meta="para:${escAttr(rec.para_id)}"></span>\n  <span data-pagefind-meta="lines:${(rec.line_ids ?? []).join(",")}"></span>\n`
    : "";
  return `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <title>${esc(rec.stem)} – ${esc(rec.line_id)}</title>
</head>
<body data-pagefind-body>
  <span data-pagefind-meta="stem:${esc(rec.stem)}"></span>
  <span data-pagefind-meta="canvas:${escAttr(rec.canvas)}"></span>
${rec.page !== undefined ? `  <span data-pagefind-meta="page:${rec.page}"></span>\n` : ""}${docSpans}  <span data-pagefind-meta="imgw:${rec.img_w}"></span>
  <span data-pagefind-meta="imgh:${rec.img_h}"></span>
  <span data-pagefind-meta="region:${escAttr(rec.region)}"></span>
  <span data-pagefind-meta="words:${rec.word_ids.join(",")}"></span>
  <span data-pagefind-meta="wordxywh:${escAttr(rec.wordxywh)}"></span>
  <span data-pagefind-meta="wordtexts:${escAttr(rec.wordtexts)}"></span>
${paraSpans}  ${filterSpans}
  <h1>${esc(rec.stem)}</h1>
  <p>${esc(rec.text)}</p>
</body>
</html>
`;
}

export interface SegmentedPage {
  relativePath: string;
  filepath: string;
  content: string;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Segment all configured sources into staging pages (in-memory).
 * Mirror of segment_sources() in indexer/segmenter.py.
 */
export function segmentSources(
  entries: NormalizedSource[],
  outputDir?: string,
  extractFacetsFn?: (
    parsedByStem: Record<string, ParsedDocument>,
    docRoots: Record<string, SegNode>,
    mapping: Record<string, unknown>,
  ) => { facets: Record<string, Array<Record<string, Set<string>>>>; stats: FacetStats },
  entitiesAliasMaps?: Record<string, Record<string, string>>,
): SegmentedPage[] {
  interface Cand { rank: number; entryIdx: number; path: string; mapping: Record<string, unknown>; docIdx: number; parsed: ParsedDocument; docId: string }
  const keyOf = (docId: string, stem: string): string => `${docId}\0${stem}`;
  const byKey = new Map<string, Cand>();
  const fileKeys: string[] = [];
  const fileKeyOf = (entryIdx: number, path: string): string => `${entryIdx}\0${path}`;
  const docIdFor = (entryDir: string, path: string): string => {
    const rel = relative(entryDir, path).split(sep).join("/");
    const slash = rel.lastIndexOf("/");
    const dot = rel.lastIndexOf(".");
    return dot > slash ? rel.slice(0, dot) : rel;
  };
  for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
    const entry = entries[entryIdx]!;
    if (!existsSync(entry.dir) || !statSync(entry.dir).isDirectory()) {
      throw new Error(`sources dir not found: ${entry.dir}`);
    }
    const mapping = entry.mapping ? loadIndexMapping(entry.mapping) : loadIndexMapping();
    const precedence = formatPrecedence(mapping);
    for (const path of walkFiles(entry.dir)) {
      const lower = path.toLowerCase();
      const dot = lower.lastIndexOf(".");
      const suffix = dot >= 0 ? lower.slice(dot) : "";
      if (!SOURCE_SUFFIXES.has(suffix)) continue;
      if ((entry.exclude ?? []).some((pat) => {
        const rx = new RegExp(`^${pat.split("*").map(escapeRegex).join(".*")}$`);
        return rx.test(basename(path));
      })) continue;
      const fmt = detectFormat(path, mapping);
      if (!fmt) {
        log.warning(`skipping unrecognised source format: ${path}`);
        continue;
      }
      const rank = precedence.indexOf(fmt) >= 0 ? precedence.indexOf(fmt) : precedence.length;
      let docs: ParsedDocument[];
      try {
        docs = parseDocuments(path, mapping);
      } catch (e) {
        log.warning(`skipping unparseable source ${path}: ${String(e)}`);
        continue;
      }
      const docId = docIdFor(entry.dir, path);
      const fk = fileKeyOf(entryIdx, path);
      if (!fileKeys.includes(fk)) fileKeys.push(fk);
      docs.forEach((parsed0, docIdx) => {
        const parsed: ParsedDocument = { ...parsed0, doc: docId };
        const key = keyOf(docId, parsed.stem);
        const prev = byKey.get(key);
        if (!prev || rank < prev.rank || (rank === prev.rank && entryIdx < prev.entryIdx)) {
          byKey.set(key, { rank, entryIdx, path, mapping, docIdx, parsed, docId });
        }
      });
    }
  }

  const ordered = [...byKey.entries()].sort(([, a], [, b]) => {
    const fa = fileKeys.indexOf(fileKeyOf(a.entryIdx, a.path));
    const fb = fileKeys.indexOf(fileKeyOf(b.entryIdx, b.path));
    if (fa !== fb) return fa - fb;
    if (a.docIdx !== b.docIdx) return a.docIdx - b.docIdx;
    return a.parsed.stem < b.parsed.stem ? -1 : a.parsed.stem > b.parsed.stem ? 1 : 0;
  });

  // Collision detection on emitted (prefix, stem): same-stem canvases
  // from different documents in one directory would share staging URLs
  // and records paths; colliding groups namespace under their doc id.
  const prefixFor = (cand: Cand): string => {
    const entry = entries[cand.entryIdx]!;
    const relDir = relative(entry.dir, join(cand.path, ".."));
    return relDir && relDir !== "." ? `${relDir.split(sep).join("/")}/` : "";
  };
  const groupCounts = new Map<string, number>();
  for (const [, cand] of ordered) {
    const gk = `${prefixFor(cand)}\0${cand.parsed.stem}`;
    groupCounts.set(gk, (groupCounts.get(gk) ?? 0) + 1);
  }

  // Facets keyed by (doc, stem): extractFacets is stem-keyed, so run it
  // per document group and merge.
  const facetsByKey: Record<string, Array<Record<string, Set<string>>>> = {};
  if (ordered.length && extractFacetsFn) {
    const byDoc = new Map<string, Record<string, ParsedDocument>>();
    const rootsByDoc = new Map<string, Record<string, SegNode>>();
    let anyMapping: Record<string, unknown> | undefined;
    for (const [, cand] of ordered) {
      anyMapping ??= cand.mapping;
      (byDoc.get(cand.docId) ?? byDoc.set(cand.docId, {}).get(cand.docId))![cand.parsed.stem] = cand.parsed;
      (rootsByDoc.get(cand.docId) ?? rootsByDoc.set(cand.docId, {}).get(cand.docId))![cand.parsed.stem] = cand.parsed._root;
    }
    for (const [docId, docParsed] of byDoc) {
      const facetsAll = extractFacetsFn(docParsed, rootsByDoc.get(docId)!, anyMapping!).facets;
      for (const [stem, stemFacets] of Object.entries(facetsAll)) {
        facetsByKey[keyOf(docId, stem)] = stemFacets;
      }
    }
    if (entitiesAliasMaps) {
      for (const stemFacets of Object.values(facetsByKey)) {
        for (const lineFacets of stemFacets) {
          for (const [key, amap] of Object.entries(entitiesAliasMaps)) {
            const cur = lineFacets[key];
            if (cur) lineFacets[key] = new Set([...cur].map((v) => amap[v] ?? v));
          }
        }
      }
    }
  }

  const pages: SegmentedPage[] = [];
  const docPageCounter = new Map<string, number>();
  for (const [key, cand] of ordered) {
    const stem = cand.parsed.stem;
    const pageNo = (docPageCounter.get(cand.docId) ?? 0) + 1;
    docPageCounter.set(cand.docId, pageNo);
    const entry = entries[cand.entryIdx]!;
    let prefix = prefixFor(cand);
    if ((groupCounts.get(`${prefix}\0${stem}`) ?? 0) > 1) prefix = `${cand.docId}/`;
    if (outputDir && entry.records) {
      const recordsDir = join(outputDir, "records");
      mkdirSync(recordsDir, { recursive: true });
      const recPath = join(recordsDir, `${prefix}${stem}.json`);
      mkdirSync(join(recPath, ".."), { recursive: true });
      writeFileSync(recPath, `${JSON.stringify(recordsSidecar(cand.parsed), null, 1)}\n`);
    }
    const recs = lineRecords(cand.parsed, facetsByKey[key] ?? [], pageNo, cand.docId);
    recs.forEach((rec, i) => {
      pages.push({ relativePath: `${prefix}${stem}_l${String(i + 1).padStart(3, "0")}.html`, filepath: cand.path, content: renderHtml(rec) });
    });
    paraRecords(recs).forEach((prec, j) => {
      pages.push({ relativePath: `${prefix}${stem}_p${String(j + 1).padStart(3, "0")}.html`, filepath: cand.path, content: renderHtml(prec) });
    });
  }
  return pages;
}
