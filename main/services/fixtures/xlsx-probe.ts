// xlsx-probe.ts — one upload through POST /api/patch/parse-xlsx, in a process of its own.
//
// Run by patch-xlsx.test.ts under a heap cap and a timeout, with the path of a file holding the
// .xlsx: an importer that inflates what it is told to, builds a sheet the size a stray cell names,
// or spins on a pathological part dies or overruns here rather than in the test runner. The upload
// is built by the parent and read from disk before the count starts, so building it does not raise
// the peak this measures. Prints one JSON line: the status, the reply, the [patch] lines, how far
// the peak resident size grew while the request ran, and how long it took.

import { readFileSync } from "node:fs";

import { tempDataDir } from "./temp-data-dir.js";

tempDataDir("stage-xlsx-probe-");

const { serviceCueRoutes } = await import("../routes/servicecue-routes.js");
const { callRoute } = await import("../routes/route-harness.js");

const file = process.argv[2];
if (!file) throw new Error("usage: xlsx-probe.ts <file.xlsx>");
const MiB = 1024 * 1024;
const body = { xlsx: readFileSync(file).toString("base64") };

const lines: string[] = [];
console.warn = (line: unknown) => void lines.push(String(line));
const before = process.resourceUsage().maxRSS * 1024;
const started = Date.now();
const r = await callRoute(serviceCueRoutes, "/api/patch/parse-xlsx", { method: "POST", body });
const ms = Date.now() - started;
const grewMiB = Math.round((process.resourceUsage().maxRSS * 1024 - before) / MiB);
process.stdout.write(`${JSON.stringify({ status: r.status, body: r.body.slice(0, 2000), lines, grewMiB, ms })}\n`);
