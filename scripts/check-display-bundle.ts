// check-display-bundle.ts — what a stage panel loads uses no regex lookbehind.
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
// `import "./x.js"`, dynamic `import("./x.js")`) or name by asset URL (`"/assets/x.js"`: the
// SSE SharedWorker, pdf.js's worker). It scans each, and the page's inline scripts, as raw text
// for `(?<=` and `(?<!`, which covers a regex literal and a RegExp source string alike; a named
// group `(?<name>` is neither.
//
// Fails closed: no build, a page with no entry script, or an import naming a file that is not
// there is an error, so a change in how the bundler writes its output cannot turn this green by
// finding nothing to read.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.ts";

/** The documents a panel can load: index.html for every display, screen and preview; app.html for
 *  /servicecue. control.html is not here: it is the phone fallback for an install with no build. */
export const DISPLAY_PAGES = ["app.html", "index.html"] as const;

/** `(?<=` or `(?<!`, with the `<` as written or escaped in a string. */
const LOOKBEHIND = /\(\?(?:<|\\x3c|\\u003c|\\u\{3c\})[=!]/gi;
/** An external script or modulepreload in a page. */
const PAGE_SCRIPT = /<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+\.m?js)["']/gi;
/** An inline script's text. */
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
/** A static or dynamic import of a sibling chunk. */
const IMPORT = /\b(?:from|import)\s*\(?\s*(["'`])(\.{1,2}\/[^"'`\s]+?\.m?js)\1/g;
/** A chunk named by its asset URL (a worker, pdf.js's worker). */
const ASSET_URL = /(["'`])(\/assets\/[^"'`\s]+?\.m?js)\1/g;

export interface Finding {
  /** The chunk, relative to the renderer build, or `<page> inline script`. */
  file: string;
  snippet: string;
}

export interface Scan {
  /** Every chunk a display page loads, relative to the renderer build, sorted. */
  chunks: string[];
  findings: Finding[];
  /** What stopped the scan from being complete. Any one fails the check. */
  errors: string[];
}

function lookbehinds(file: string, text: string): Finding[] {
  return [...text.matchAll(LOOKBEHIND)].map((m) => ({
    file,
    snippet: text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, " "),
  }));
}

export function scanDisplayBundle(buildDir: string, pages: readonly string[] = DISPLAY_PAGES): Scan {
  const rendererDir = path.resolve(buildDir);
  const errors: string[] = [];
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const rel = (file: string) => path.relative(rendererDir, file).split(path.sep).join("/");

  const visit = (file: string, from: string) => {
    if (seen.has(file)) return;
    if (!fs.existsSync(file)) {
      errors.push(`${from} loads ${rel(file)}, which is not in the build`);
      return;
    }
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    findings.push(...lookbehinds(rel(file), text));
    for (const m of text.matchAll(IMPORT)) visit(path.resolve(path.dirname(file), m[2]!), rel(file));
    for (const m of text.matchAll(ASSET_URL)) visit(path.join(rendererDir, m[2]!), rel(file));
  };

  for (const page of pages) {
    const pageFile = path.join(rendererDir, page);
    if (!fs.existsSync(pageFile)) {
      errors.push(`${page} is not in ${rendererDir}: build the renderer first`);
      continue;
    }
    const html = fs.readFileSync(pageFile, "utf8");
    for (const m of html.matchAll(INLINE_SCRIPT)) findings.push(...lookbehinds(`${page} inline script`, m[1]!));
    const entries = [...html.matchAll(PAGE_SCRIPT)].map((m) => m[1]!);
    if (entries.length === 0) errors.push(`${page} loads no script, so there is nothing to check`);
    for (const src of entries) {
      const file = src.startsWith("/") ? path.join(rendererDir, src) : path.resolve(rendererDir, src);
      visit(file, page);
    }
  }

  return { chunks: [...seen].map(rel).sort(), findings, errors };
}

function main(): void {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = path.resolve(process.argv[2] ?? path.join(root, "build", "renderer"));
  const { chunks, findings, errors } = scanDisplayBundle(dir);
  for (const e of errors) console.error(`[display-bundle] ${e}`);
  for (const f of findings) {
    console.error(`[display-bundle] ${f.file} has a regex lookbehind, which an old panel browser cannot parse: …${f.snippet}…`);
  }
  if (errors.length > 0) process.exitCode = 2;
  else if (findings.length > 0) process.exitCode = 1;
  else console.log(`[display-bundle] no lookbehind in the ${chunks.length} chunks a panel can load: ${chunks.join(", ")}`);
}

if (isMain(import.meta.url, process.argv[1])) main();
