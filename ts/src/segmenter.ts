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
  pageOrderFrom: string | null;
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
          xpath: "//*[local-name()='facsimile']/*[local-name()='surface'][1]",
          width: "@lrx",
          height: "@lry",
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
        canvas: { xpath: "//*[local-name()='Page'][1]", width: "@imageWidth", height: "@imageHeight" },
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
        canvas: { xpath: "//*[local-name()='Page'][1]", width: "@WIDTH", height: "@HEIGHT" },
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
        canvas: { css: ".ocr_page", bboxTitle: true },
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
    pageOrder: {
      tei: { xpath: "//*[local-name()='surface']", stem: "graphic/@url|@xml:id" },
      page: { xpath: "//*[local-name()='Page']", stem: "@imageFilename" },
      alto: { xpath: "//*[local-name()='Page']", stem: "@ID" },
      hocr: { css: ".ocr_page", stem: "@id" },
      manifest: { json: "items[*].id" },
    },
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

function descendantsAll(el: SegNode): SegNode[] {
  const out: SegNode[] = [];
  const walk = (n: SegNode): void => { for (const c of n.children) { out.push(c); walk(c); } };
  walk(el);
  return out;
}

// ---------------------------------------------------------------- parsing

type Spec = Record<string, unknown>;

function specOf(formatSpec: Spec, key: string): Spec {
  return ((formatSpec[key] ?? {}) as Spec);
}

export function parseDocument(filepath: string, mapping?: Record<string, unknown>): ParsedDocument {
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
  const stem = stemOf(filepath, m);

  const canvasEl = first(doc, specOf(spec, "canvas"));
  if (!canvasEl) throw new Error(`${filepath}: canvas element not found for format ${fmt}`);
  let imgW = 0, imgH = 0;
  const canvasSpec = specOf(spec, "canvas");
  if (canvasSpec["bboxTitle"]) {
    const cb = titleBbox(canvasEl);
    if (cb) { imgW = cb[0] + cb[2]; imgH = cb[1] + cb[3]; }
  } else {
    imgW = Number(canvasEl.attrs[String(canvasSpec["width"]).replace(/^@/, "")] || 0);
    imgH = Number(canvasEl.attrs[String(canvasSpec["height"]).replace(/^@/, "")] || 0);
  }
  const lineEls = select(doc, specOf(spec, "line"));
  const wordElsOf = (lineEl: SegNode): SegNode[] => select(lineEl, specOf(spec, "word"));

  if (!(imgW > 0) || !(imgH > 0)) {
    throw new Error(`${filepath}: invalid canvas size ${imgW}x${imgH}`);
  }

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
    for (const pEl of descendantsOf(doc, paraTag)) {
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
      ? cssSelectSimple(doc, `.${ancestorClass}`)
      : descendantsOf(doc, ancestorTag!);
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

  return {
    stem,
    format: fmt,
    img_w: imgW,
    img_h: imgH,
    source_file: basename(filepath),
    lines,
    _root: doc,
  };
  void descendantsAll;
}

export function recordsSidecar(parsed: ParsedDocument): Record<string, unknown> {
  return {
    canvas: { id: parsed.stem, width: parsed.img_w, height: parsed.img_h },
    source: { format: parsed.format, file: parsed.source_file },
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
  /** 1-based page number (only when a page order was derived). */
  page?: number;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string): string => esc(s).replace(/"/g, "&quot;");

export function lineRecords(
  parsed: ParsedDocument,
  facetLines: Array<Record<string, Set<string>>>,
  page?: number | null,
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
    out.push(paraRec);
  }
  return out;
}

export function renderHtml(rec: RenderRecord): string {
  const filterSpans = Object.entries(rec.facets)
    .flatMap(([key, values]) => values.map((v) => `  <span data-pagefind-filter="${key}" hidden>${esc(v)}</span>`))
    .join("\n");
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
${rec.page !== undefined ? `  <span data-pagefind-meta="page:${rec.page}"></span>\n` : ""}  <span data-pagefind-meta="imgw:${rec.img_w}"></span>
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
function normalizeOrderStem(value: string, mapping: Record<string, unknown>): string {
  let stem = value.trim().split(/[/\\]/).pop() ?? "";
  const dot = stem.lastIndexOf(".");
  if (dot > 0) stem = stem.slice(0, dot);
  const patterns = ((mapping["stem"] ?? {}) as Record<string, unknown>);
  const rx = patterns["stripPrefixRegex"];
  if (typeof rx === "string" && rx) stem = stem.replace(new RegExp(rx), "");
  for (const suffix of (patterns["stripSuffixes"] as string[] | undefined) ?? []) {
    if (stem.endsWith(suffix)) stem = stem.slice(0, stem.length - suffix.length);
  }
  return stem;
}

function jsonPathValues(doc: unknown, expr: string): string[] {
  let current: unknown[] = [doc];
  for (const segment of expr.split(".")) {
    if (!segment) continue;
    const m = /^([^\[\]]+)?(?:\[(\*|\d+)\])?$/.exec(segment);
    if (!m) throw new Error(`unsupported json path segment: ${segment} in ${expr}`);
    const [, key, index] = m;
    const nxt: unknown[] = [];
    for (const node of current) {
      let val: unknown = node;
      if (key) val = (node as Record<string, unknown> | null)?.[key];
      if (index === "*") {
        if (Array.isArray(val)) {
          for (const item of val) nxt.push(item as unknown);
        }
      } else if (index !== undefined) {
        if (Array.isArray(val) && Number(index) < val.length) nxt.push(val[Number(index)]);
      } else {
        nxt.push(val);
      }
    }
    current = nxt;
  }
  return current.flatMap((v) =>
    v === null || v === undefined || (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") || String(v) === ""
      ? []
      : [String(v)],
  );
}

/** Derive 1-based page numbers from an order document (mapping-driven).

 * XML/HTML documents are segmented by the mapping's `pageOrder:`
 * binding for their detected format; JSON manifests use the binding's
 * JSON path. Throws on unrecognised documents, empty extractions, or
 * duplicate stems. Mirror of derive_page_order() in segmenter.py. */
export function derivePageOrder(filepath: string, mapping?: Record<string, unknown>): Map<string, number> {
  const m = mapping ?? loadIndexMapping();
  const bindings = (m["pageOrder"] ?? {}) as Record<string, Record<string, unknown>>;
  const dot = filepath.lastIndexOf(".");
  const suffix = dot >= 0 ? filepath.slice(dot).toLowerCase() : "";
  let rawStems: string[] = [];

  if (suffix === ".json") {
    const binding = bindings["manifest"];
    if (!binding || !("json" in binding)) {
      throw new Error(`${filepath}: no pageOrder.manifest binding in mapping`);
    }
    const doc: unknown = JSON.parse(readFileSync(filepath, "utf-8"));
    rawStems = jsonPathValues(doc, String(binding["json"]));
  } else if (SOURCE_SUFFIXES.has(suffix)) {
    let tree: SegNode;
    try {
      tree = loadTree(readFileSync(filepath, "utf-8"));
    } catch (e) {
      throw new Error(`${filepath}: cannot parse page order document: ${String(e)}`);
    }
    const fmt = detectOnTree(tree, m);
    const binding = fmt ? bindings[fmt] : undefined;
    if (!binding) {
      throw new Error(`${filepath}: unrecognised page order document format`);
    }
    for (const el of select(tree, binding)) {
      const raw = extractText(el, binding["stem"], new Map(), "");
      if (!raw) {
        throw new Error(`${filepath}: pageOrder element without stem (${String(binding["stem"])})`);
      }
      rawStems.push(raw);
    }
  } else {
    throw new Error(`${filepath}: unsupported page order document (expected XML/HTML/JSON)`);
  }

  const order = new Map<string, number>();
  rawStems.forEach((raw, i) => {
    const stem = normalizeOrderStem(raw, m);
    if (!stem) throw new Error(`${filepath}: empty stem derived from ${JSON.stringify(raw)}`);
    if (order.has(stem)) throw new Error(`${filepath}: duplicate stem in page order: ${stem}`);
    order.set(stem, i + 1);
  });
  if (!order.size) throw new Error(`${filepath}: page order document yielded no pages`);
  return order;
}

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
  interface Cand { rank: number; entryIdx: number; path: string; mapping: Record<string, unknown> }
  const byStem = new Map<string, Cand>();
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
      const stem = stemOf(path, mapping);
      const rank = precedence.indexOf(fmt) >= 0 ? precedence.indexOf(fmt) : precedence.length;
      const prev = byStem.get(stem);
      if (!prev || rank < prev.rank || (rank === prev.rank && entryIdx < prev.entryIdx)) {
        byStem.set(stem, { rank, entryIdx, path, mapping });
      }
    }
  }

  const stemsSorted = [...byStem.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const parsedByStem: Record<string, ParsedDocument> = {};
  const docRoots: Record<string, SegNode> = {};
  const mappings: Record<string, Record<string, unknown>> = {};
  for (const [stem, cand] of stemsSorted) {
    const parsed = parseDocument(cand.path, cand.mapping);
    parsedByStem[stem] = parsed;
    docRoots[stem] = parsed._root;
    mappings[stem] = cand.mapping;
  }

  let facetsByStem: Record<string, Array<Record<string, Set<string>>>> = {};
  if (Object.keys(parsedByStem).length && extractFacetsFn) {
    const anyMapping = mappings[Object.keys(mappings)[0]!]!;
    facetsByStem = extractFacetsFn(parsedByStem, docRoots, anyMapping).facets;
    if (entitiesAliasMaps) {
      for (const stemFacets of Object.values(facetsByStem)) {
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
  const orderMaps = new Map<number, Map<string, number>>();
  for (const [stem, cand] of stemsSorted) {
    const parsed = parsedByStem[stem]!;
    const entry = entries[cand.entryIdx]!;
    if (outputDir && entry.records) {
      const recordsDir = join(outputDir, "records");
      mkdirSync(recordsDir, { recursive: true });
      writeFileSync(join(recordsDir, `${stem}.json`), `${JSON.stringify(recordsSidecar(parsed), null, 1)}\n`);
    }
    let pageNo: number | undefined;
    const orderFrom = entry.pageOrderFrom;
    if (orderFrom) {
      if (!orderMaps.has(cand.entryIdx)) {
        orderMaps.set(cand.entryIdx, derivePageOrder(orderFrom, cand.mapping));
      }
      const omap = orderMaps.get(cand.entryIdx)!;
      const found = omap.get(stem);
      if (found === undefined) {
        throw new Error(`${cand.path}: stem '${stem}' not in page order document ${orderFrom}`);
      }
      pageNo = found;
    }
    const recs = lineRecords(parsed, facetsByStem[stem] ?? [], pageNo);
    const relDir = relative(entry.dir, join(cand.path, ".."));
    const prefix = relDir && relDir !== "." ? `${relDir.split(sep).join("/")}/` : "";
    recs.forEach((rec, i) => {
      pages.push({ relativePath: `${prefix}${stem}_l${String(i + 1).padStart(3, "0")}.html`, filepath: cand.path, content: renderHtml(rec) });
    });
    paraRecords(recs).forEach((prec, j) => {
      pages.push({ relativePath: `${prefix}${stem}_p${String(j + 1).padStart(3, "0")}.html`, filepath: cand.path, content: renderHtml(prec) });
    });
  }
  return pages;
}
