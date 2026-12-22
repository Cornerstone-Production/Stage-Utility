// The static files: the Vite-built renderer, served with its type, its cache rule
// and gzip, and the legacy control page that answers when there is no build.
// remote-server.ts asks tryServeStatic before its own routes and serveControlPage
// after them.

import * as fs from "fs/promises";
import * as path from "path";
import * as zlib from "node:zlib";
import { fileURLToPath } from "url";
import type * as http from "http";

import { APP_ROOT } from "./app-root.js";
import { errnoCode } from "./errors.js";
import { brandHtml } from "./install-metadata.js";
import { error } from "./routes/context.js";
import { isOperatorPath } from "./routes/operator-paths.js";
import { scrub } from "./scrub.js";
import { SERVER_VERSION } from "./server-version.js";
import { stageController } from "./stage-controller.js";

// ── Static renderer build path candidates ──────────────────────────────────────
// Resolved against the install root, NOT the working directory. A packaged
// install is launched from wherever the operator happens to be — `brew install`
// then running the binary from the home directory looked for
// ~/build/renderer, found nothing, and served "Control page not found" while
// the files sat correctly in libexec/build/renderer.
const RENDERER_BUILD_DIR = path.join(APP_ROOT, "build", "renderer");

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve control.html with a multi-candidate fallback so it works whether
// run from a build output dir or directly via tsx.
const CONTROL_HTML_CANDIDATES = [
  path.join(__dirname, "..", "control.html"),           // build output
  path.join(__dirname, "..", "..", "control.html"),     // tsx dev
  path.join(APP_ROOT, "control.html"),                  // install root
  path.join(APP_ROOT, "public", "control.html"),        // public/
];

// gzip for static text assets — a Pi re-downloads the whole (re-fingerprinted) build
// on each deploy, and ~736 KB of JS/CSS/HTML collapses to ~217 KB. Immutable
// /assets/* are content-hashed, so compress once and cache the bytes forever.
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".svg", ".json", ".webmanifest"]);
const gzipCache = new Map<string, Buffer>();
function acceptsGzip(acceptEncoding: string | undefined): boolean {
  return typeof acceptEncoding === "string" && /\bgzip\b/.test(acceptEncoding);
}
function sendStatic(
  res: http.ServerResponse,
  data: Buffer,
  mime: string,
  cacheControl: string,
  ext: string,
  acceptEncoding: string | undefined,
  cacheKey: string | null, // non-null → immutable, cache the gzipped bytes
): void {
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Cache-Control": cacheControl,
    Vary: "Accept-Encoding",
  };
  if (COMPRESSIBLE.has(ext) && data.length > 1024 && acceptsGzip(acceptEncoding)) {
    let gz = cacheKey ? gzipCache.get(cacheKey) : undefined;
    if (!gz) {
      gz = zlib.gzipSync(data);
      if (cacheKey) gzipCache.set(cacheKey, gz);
    }
    headers["Content-Encoding"] = "gzip";
    res.writeHead(200, headers);
    res.end(gz);
  } else {
    res.writeHead(200, headers);
    res.end(data);
  }
}

/** Try to serve a file from the Vite renderer build. Returns true if handled. */
export async function tryServeStatic(pathname: string, res: http.ServerResponse, acceptEncoding?: string): Promise<boolean> {
  // Clean-URL entry points → built HTML files:
  //   /                     → kiosk (index.html)
  //   /settings, /history, … → operator app (app.html); see operator-paths.ts
  //   /display-1, /foo, …   → fall through to the SPA fallback (kiosk)
  let urlPath: string;
  if (pathname === "/index.html") {
    urlPath = "/index.html";
  } else if (isOperatorPath(pathname)) {
    // Checked before the generic fall-through so a nested route like
    // /servicecue/sunday/full reaches app.html rather than the kiosk SPA
    // fallback. The dev server applies the same test (vite.config.ts).
    urlPath = "/app.html";
  } else {
    urlPath = pathname;
  }
  const candidate = path.join(RENDERER_BUILD_DIR, urlPath.replace(/^\//, ""));

  // One read, no access() first: a check then a read is a race (the file can
  // change between them).
  let data: Buffer | null = null;
  try {
    data = await fs.readFile(candidate);
  } catch (err) {
    if (!isNotThere(err)) return answerUnreadable(res, candidate, err);
  }
  if (data) {
    const ext = path.extname(candidate).toLowerCase();
    const mime =
      ext === ".html" ? "text/html; charset=utf-8" :
      ext === ".js"   ? "application/javascript" :
      ext === ".mjs"  ? "application/javascript" :
      ext === ".css"  ? "text/css" :
      ext === ".svg"  ? "image/svg+xml" :
      ext === ".png"  ? "image/png" :
      ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" :
      ext === ".ico"  ? "image/x-icon" :
      ext === ".woff2" ? "font/woff2" :
      // Browsers ignore a web app manifest served as octet-stream, which drops
      // the Add-to-Home-Screen icon on Android/Chrome.
      ext === ".webmanifest" ? "application/manifest+json" :
      ext === ".json" ? "application/json" :
      "application/octet-stream";
    // Vite fingerprints everything under /assets/, so cache those forever;
    // everything else (HTML, manifest, icons) must revalidate so a new build is
    // picked up immediately instead of Safari serving a stale page.
    const immutable = urlPath.startsWith("/assets/");
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    // Stamp the served HTML with the version it was built at, so an installed
    // PWA can tell its cached shell is stale vs. the live server and self-reload
    // (see useStageState). Content-hashed /assets are never rewritten.
    let out = data;
    if (ext === ".html") {
      const stamped = data.toString("utf-8").replace("</head>", `<script>window.__APP_VERSION__=${JSON.stringify(SERVER_VERSION)}</script></head>`);
      // Only the two app documents carry the operator's name: control.html is a
      // different page with a title of its own.
      const named = urlPath === "/index.html" || urlPath === "/app.html";
      out = Buffer.from(named ? brandHtml(stamped, stageController.getState().appName) : stamped, "utf-8");
    }
    sendStatic(res, out, mime, cacheControl, ext, acceptEncoding, immutable ? candidate : null);
    return true;
  }

  // SPA fallback: for HTML-like routes (no extension), serve index.html
  if (!path.extname(urlPath)) {
    const fallback = path.join(RENDERER_BUILD_DIR, "index.html");
    let index: Buffer;
    try {
      index = await fs.readFile(fallback);
    } catch (err) {
      // Not there: no renderer build, so the legacy control page answers.
      return isNotThere(err) ? false : answerUnreadable(res, fallback, err);
    }
    // Branded like the entry documents above: /display-1 is the kiosk shell too,
    // and an install from there reads the same home-screen label.
    const html = Buffer.from(brandHtml(index.toString("utf-8"), stageController.getState().appName), "utf-8");
    sendStatic(res, html, "text/html; charset=utf-8", "no-cache", ".html", acceptEncoding, null);
    return true;
  }

  return false;
}

/**
 * The read failures that mean nothing is there to serve: the path is missing,
 * runs through a file (`/index.html/x`), names a directory (`/assets`), or is
 * longer than the disk takes a name. Wider than isNotFound on purpose: each is a
 * URL a client made up. Anything else, EACCES after an update included, is a
 * file the server cannot read.
 */
const NOT_THERE = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ENAMETOOLONG"]);
const isNotThere = (err: unknown): boolean => NOT_THERE.has(errnoCode(err) ?? "");

/** Build files already logged as unreadable, so one is one line however often it
 *  is asked for. Capped, because an unreadable directory makes every path under
 *  it a different unreadable file. */
const loggedUnreadable = new Set<string>();
const MAX_LOGGED_UNREADABLE = 100;

/** Answer 500 for a build file that is there and cannot be read, logging it once. */
function answerUnreadable(res: http.ServerResponse, file: string, err: unknown): true {
  const name = path.relative(RENDERER_BUILD_DIR, file);
  if (!loggedUnreadable.has(name) && loggedUnreadable.size < MAX_LOGGED_UNREADABLE) {
    loggedUnreadable.add(name);
    console.error(`[remote-server] could not read the app's ${scrub(name)} (${scrub(errnoCode(err) ?? err)})`);
  }
  error(res, "The server could not read the app's files. The log page has the cause.", 500);
  return true;
}

/** Serve the phone control page (legacy fallback), or say it is missing. Each
 *  candidate is read outright, never checked first: a check then a read is a
 *  race. A candidate that is not there is skipped; one that is there but cannot
 *  be read is thrown, and the request handler logs it and answers 500. */
export async function serveControlPage(res: http.ServerResponse): Promise<void> {
  for (const candidate of CONTROL_HTML_CANDIDATES) {
    let html: string;
    try {
      html = await fs.readFile(candidate, "utf-8");
    } catch (err) {
      if (isNotThere(err)) continue;
      throw err;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }
  res.writeHead(404);
  res.end("Control page not found");
}
