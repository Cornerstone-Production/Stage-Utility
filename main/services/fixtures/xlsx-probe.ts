// xlsx-probe.ts — one crafted upload through POST /api/patch/parse-xlsx, in a process of its own.
//
// Run by patch-xlsx-bounded.test.ts under a heap cap and a timeout: an importer that inflates
// what it is told to, or builds a sheet the size a stray cell names, dies here rather than in
// the test runner. Prints one JSON line: the status, the reply, the [patch] lines, and how far
// the peak resident size grew while the request ran.

import { tempDataDir } from "./temp-data-dir.js";
import { farCell, lyingLocalHeader, unlistedEntry } from "./xlsx-crafted.js";

tempDataDir("stage-xlsx-probe-");

const { serviceCueRoutes } = await import("../routes/servicecue-routes.js");
const { callRoute } = await import("../routes/route-harness.js");

const kind = process.argv[2];
const MiB = 1024 * 1024;
const upload =
  kind === "lying-header" ? lyingLocalHeader(300)
  : kind === "unlisted-entry" ? unlistedEntry(300)
  : kind === "far-cell" ? await farCell("XFD200000", 200_000)
  : null;
if (!upload) throw new Error(`unknown probe ${kind}`);

const lines: string[] = [];
console.warn = (line: unknown) => void lines.push(String(line));
const before = process.resourceUsage().maxRSS * 1024;
const started = Date.now();
const r = await callRoute(serviceCueRoutes, "/api/patch/parse-xlsx", { method: "POST", body: { xlsx: upload.toString("base64") } });
const grewMiB = Math.round((process.resourceUsage().maxRSS * 1024 - before) / MiB);
process.stdout.write(`${JSON.stringify({ bytes: upload.length, status: r.status, body: r.body, lines, grewMiB, ms: Date.now() - started })}\n`);
