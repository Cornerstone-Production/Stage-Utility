// check-display-bundle.ts — what a stage panel loads uses no regex lookbehind, and no dynamic
// viewport unit without a fallback.
//
//   node scripts/check-display-bundle.ts [build/renderer]
//
// Displays include Ross Ultritouch panels, which run DashBoard's fallback browser: an old
// WebKit with no lookbehind. There, `/(?<=a)b/` is a SyntaxError when the chunk is parsed and
// `new RegExp("(?<!a)b")` throws when the line runs; at module level either one stops the chunk
// and every display goes blank. app.html is held to it too: it serves /servicecue, which a panel
// opens as a stage rundown (docs/display-urls.md).
//
// Reads the BUILT output, not the source: what matters is what the page loads, after the bundler
// has decided which modules reach which chunk. From each page in DISPLAY_PAGES it follows the
// entry and modulepreload scripts, then every chunk those import (static `from "./x.js"` and
// `import "./x.js"`, dynamic `import("./x.js")`, with or without a `?v=1` after the name) or name
// by asset URL (`"/assets/x.js"`: the SSE SharedWorker, pdf.js's worker) or by
// `new URL("x.js", import.meta.url)`. It scans each, and the page's inline scripts, as raw text
// for `(?<=` and `(?<!`, which covers a regex literal and a RegExp source string alike, the
// string with any of those characters escaped (`"\x28?<=a)"`); a named group `(?<name>` is neither.
//
// Not followed, because there is nothing to resolve: a chunk named by an expression
// (`import(this.workerSrc)`, `new URL(name, import.meta.url)`). The real build has a few, none of
// them a chunk the literal references above do not already reach.
//
// The same browser has no dynamic viewport units (`100dvh`, `svh`, `lvh`) and drops a declaration
// that uses one. A page sized by `height: 100dvh` alone then has no height, and its flex-1 columns
// collapse. So in each stylesheet a page links, and its inline styles, a declaration with one is
// either inside an `@supports` that names the unit, or follows a declaration of the same property
// in the same rule (the fallback the browser keeps). Read from the build because the minifier
// keeps only the last of two declarations of a property in a rule: `height: 100vh; height:
// 100dvh` in the source is `height:100dvh` in what ships.
//
// Fails closed: no build, a page with no entry script or no stylesheet, or an import naming a file
// that is not there is an error, so a change in how the bundler writes its output cannot turn this
// green by finding nothing to read.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.ts";

/** The documents a panel can load: index.html for every display, screen and preview; app.html for
 *  /servicecue. control.html is not here: it is the phone fallback for an install with no build. */
export const DISPLAY_PAGES = ["app.html", "index.html"] as const;

/** A character as source text can spell it: itself, or a \xNN, \uNNNN or \u{N} escape. */
const spelled = (ch: string) => {
  const hex = ch.charCodeAt(0).toString(16).padStart(2, "0");
  return `(?:${ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|\\\\x${hex}|\\\\u00${hex}|\\\\u\\{0*${hex}\\})`;
};
/** `(?<=` or `(?<!`, each character as written or escaped in a string: `"\x28?<=a)"` is the same
 *  regex as `/(?<=a)/`. A backslash before a plain character is not told apart from a literal's own
 *  escape, so `"\(?<=a)"` and `/\(?<=a/` both count: a false alarm fails loudly, a miss would not. */
const LOOKBEHIND = new RegExp(`${spelled("(")}${spelled("?")}${spelled("<")}(?:${spelled("=")}|${spelled("!")})`, "gi");
/** An external script or modulepreload in a page. */
const PAGE_SCRIPT = /<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+\.m?js)["']/gi;
/** A stylesheet a page links. */
const PAGE_STYLESHEET = /<link\b(?=[^>]*\brel=["']stylesheet["'])[^>]*?\bhref=["']([^"']+\.css)["']/gi;
/** An inline style block's text. */
const INLINE_STYLE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
/** A length in a dynamic, small or large viewport unit. */
const VIEWPORT_UNIT = /\d(?:\.\d+)?[dsl]v(?:h|w|min|max|i|b)\b/i;
/** An inline script's text. */
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
/** A static or dynamic import of a sibling chunk, with or without a `?v=1` or `#x` after it. */
const IMPORT = /\b(?:from|import)\s*\(?\s*(["'`])(\.{1,2}\/[^"'`\s?#]+?\.m?js)(?:[?#][^"'`\s]*)?\1/g;
/** A chunk named by its asset URL (a worker, pdf.js's worker). */
const ASSET_URL = /(["'`])(\/assets\/[^"'`\s?#]+?\.m?js)(?:[?#][^"'`\s]*)?\1/g;
/** A chunk named relative to the one that names it: `new URL("w.js", import.meta.url)`, which is
 *  how a bundler writes a worker, and what `new Worker(...)` is handed. */
const URL_FROM_META = /\bnew\s+URL\(\s*(["'`])([^"'`\s?#]+?\.m?js)(?:[?#][^"'`\s]*)?\1\s*,\s*(?:(["'`])\3\s*\+\s*)?import\.meta\.url/g;

export interface Finding {
  /** The chunk, relative to the renderer build, or `<page> inline script`. */
  file: string;
  snippet: string;
}

export interface Scan {
  /** Every chunk a display page loads, relative to the renderer build, sorted. */
  chunks: string[];
  findings: Finding[];
  /** Each declaration with a dynamic viewport unit an old panel browser would be left without. */
  viewportUnits: Finding[];
  /** What stopped the scan from being complete. Any one fails the check. */
  errors: string[];
}

function lookbehinds(file: string, text: string): Finding[] {
  return [...text.matchAll(LOOKBEHIND)].map((m) => ({
    file,
    snippet: text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, " "),
  }));
}

/**
 * Each declaration in `css` that uses a dynamic viewport unit with nothing to fall back on: not
 * inside an `@supports` naming one, and not after a declaration of the same property in its rule.
 * A small walk over blocks rather than a parser: what it reads is the minifier's output.
 */
export function viewportUnitsWithoutFallback(file: string, css: string): Finding[] {
  const found: Finding[] = [];
  const preludes: string[] = [];
  /** For each open block, the properties declared in it so far without a viewport unit. */
  const fallbacks: Set<string>[] = [new Set()];
  let start = 0;
  const declaration = (text: string) => {
    const colon = text.indexOf(":");
    if (colon < 0 || text.startsWith("@")) return;
    const property = text.slice(0, colon).trim().toLowerCase();
    const declared = fallbacks[fallbacks.length - 1]!;
    // A string's text is not a length: `content: "100dvh"` sizes nothing.
    if (!VIEWPORT_UNIT.test(text.slice(colon + 1).replace(/"[^"]*"|'[^']*'/g, '""'))) {
      declared.add(property);
      return;
    }
    const guarded = preludes.some((p) => /^@supports\b/i.test(p) && VIEWPORT_UNIT.test(p));
    if (!guarded && !declared.has(property)) found.push({ file, snippet: `${preludes.at(-1) ?? ""}{${text}}` });
  };
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '"' || c === "'") {
      i = css.indexOf(c, i + 1);
      if (i < 0) break;
    } else if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
      start = i + 1;
    } else if (c === "{") {
      preludes.push(css.slice(start, i).trim());
      fallbacks.push(new Set());
      start = i + 1;
    } else if (c === ";" || c === "}") {
      declaration(css.slice(start, i).trim());
      if (c === "}") {
        preludes.pop();
        fallbacks.pop();
      }
      start = i + 1;
    }
  }
  return found;
}

export function scanDisplayBundle(buildDir: string, pages: readonly string[] = DISPLAY_PAGES): Scan {
  const rendererDir = path.resolve(buildDir);
  const errors: string[] = [];
  const findings: Finding[] = [];
  const viewportUnits: Finding[] = [];
  const seen = new Set<string>();
  const sheets = new Set<string>();
  const rel = (file: string) => path.relative(rendererDir, file).split(path.sep).join("/");

  const visit = (file: string, from: string) => {
    if (seen.has(file)) return;
    if (!fs.existsSync(file)) {
      // One chunk can be named two ways in a file (an asset URL and a new URL), so say it once.
      const error = `${from} loads ${rel(file)}, which is not in the build`;
      if (!errors.includes(error)) errors.push(error);
      return;
    }
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    findings.push(...lookbehinds(rel(file), text));
    for (const m of text.matchAll(IMPORT)) visit(path.resolve(path.dirname(file), m[2]!), rel(file));
    for (const m of text.matchAll(ASSET_URL)) visit(path.join(rendererDir, m[2]!), rel(file));
    for (const m of text.matchAll(URL_FROM_META)) {
      const at = m[2]!;
      visit(at.startsWith("/") ? path.join(rendererDir, at) : path.resolve(path.dirname(file), at), rel(file));
    }
  };

  for (const page of pages) {
    const pageFile = path.join(rendererDir, page);
    if (!fs.existsSync(pageFile)) {
      errors.push(`${page} is not in ${rendererDir}: build the renderer first`);
      continue;
    }
    const html = fs.readFileSync(pageFile, "utf8");
    for (const m of html.matchAll(INLINE_SCRIPT)) findings.push(...lookbehinds(`${page} inline script`, m[1]!));
    for (const m of html.matchAll(INLINE_STYLE)) viewportUnits.push(...viewportUnitsWithoutFallback(`${page} inline style`, m[1]!));
    const links = [...html.matchAll(PAGE_STYLESHEET)].map((m) => m[1]!);
    if (links.length === 0) errors.push(`${page} links no stylesheet, so there is nothing to check`);
    for (const href of links) {
      const file = href.startsWith("/") ? path.join(rendererDir, href) : path.resolve(rendererDir, href);
      if (sheets.has(file)) continue;
      sheets.add(file);
      if (!fs.existsSync(file)) errors.push(`${page} links ${rel(file)}, which is not in the build`);
      else viewportUnits.push(...viewportUnitsWithoutFallback(rel(file), fs.readFileSync(file, "utf8")));
    }
    const entries = [...html.matchAll(PAGE_SCRIPT)].map((m) => m[1]!);
    if (entries.length === 0) errors.push(`${page} loads no script, so there is nothing to check`);
    for (const src of entries) {
      const file = src.startsWith("/") ? path.join(rendererDir, src) : path.resolve(rendererDir, src);
      visit(file, page);
    }
  }

  return { chunks: [...seen].map(rel).sort(), findings, viewportUnits, errors };
}

function main(): void {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = path.resolve(process.argv[2] ?? path.join(root, "build", "renderer"));
  const { chunks, findings, viewportUnits, errors } = scanDisplayBundle(dir);
  for (const e of errors) console.error(`[display-bundle] ${e}`);
  for (const f of findings) {
    console.error(`[display-bundle] ${f.file} has a regex lookbehind, which an old panel browser cannot parse: …${f.snippet}…`);
  }
  for (const f of viewportUnits) {
    console.error(`[display-bundle] ${f.file} uses a dynamic viewport unit with no fallback, which an old panel browser drops: ${f.snippet}`);
  }
  if (errors.length > 0) process.exitCode = 2;
  else if (findings.length + viewportUnits.length > 0) process.exitCode = 1;
  else console.log(`[display-bundle] no lookbehind in the ${chunks.length} chunks a panel can load, and every dynamic viewport unit has a fallback: ${chunks.join(", ")}`);
}

if (isMain(import.meta.url, process.argv[1])) main();
