// An archive import unpacks to a scratch folder on disk, one entry at a time,
// and removes the folder however the import ends: a heavy install's archive
// unpacks to 210 to 730 MB, and a Pi has 1 to 4 GB of memory.

import { strict as assert } from "node:assert";
import fsp from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import * as v8 from "node:v8";
import * as vm from "node:vm";

import { strToU8, zipSync } from "fflate";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-scratch-");

const { ARCHIVE_KIND, importArchive, inspectArchive } = await import("./archive-bundle.js");
const { ArchiveScratchError, dropScratch, makeScratch, scratchRoot, unzipBounded } = await import("./archive-unzip.js");
const { archiveRoot } = await import("./archive-paths.js");
const { archiveRoutes } = await import("../routes/archive-routes.js");
const { callRoute } = await import("../routes/route-harness.js");

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

const MB = 1024 * 1024;
const DATE = "2026-11-01";

function manifest(services: { serviceKey: string; dir: string | null }[]): Uint8Array {
  return strToU8(
    JSON.stringify({
      kind: ARCHIVE_KIND,
      version: 1,
      appVersion: "0",
      createdAt: `${DATE}T00:00:00.000Z`,
      services: services.map((s) => ({ ...s, serviceDate: DATE })),
    }),
  );
}

/** About `bytes` of meter rows, packing like a real spl.csv (6 or 7 to 1). */
function meterRows(bytes: number, seed: number): Uint8Array {
  const rows: string[] = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const row = `${new Date(Date.parse(`${DATE}T09:00:00Z`) + i * 1000).toISOString()},${(seed * 7919 + i * 104729) % 1000003},${(i * 31) % 97}.${i % 10}\n`;
    rows.push(row);
    size += row.length;
  }
  return strToU8(rows.join(""));
}

async function scratchEntries(): Promise<string[]> {
  return (await fs.readdir(scratchRoot()).catch(() => [])).sort();
}

test("an import holds one entry in memory at a time, not the archive unpacked", async (t) => {
  recordConsole(t);
  // 24 raw files of 4 MB: 96 MB unpacked. Held together, as an import once did,
  // that is 96 MB of buffers on top of the zip for the whole write phase.
  const entries = 24;
  const body = meterRows(4 * MB, 1);
  const files: Record<string, Uint8Array> = { "manifest.json": manifest([{ serviceKey: "st1:pM:t1", dir: "mem" }]) };
  for (let n = 0; n < entries; n++) files[`archive/mem/blob-${n}.bin`] = body;
  const zip = zipSync(files, { level: 6 });

  gc();
  const baseline = process.memoryUsage().arrayBuffers;
  let peak = baseline;
  const sample = () => {
    gc();
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
  };
  const timer = setInterval(sample, 1);
  let res;
  try {
    res = await importArchive(zip);
  } finally {
    clearInterval(timer);
  }
  assert.deepEqual(res.added, ["st1:pM:t1"]);
  assert.deepEqual(res.rawFilesFailed, []);
  assert.equal((await fs.readdir(path.join(archiveRoot(), (await fs.readdir(archiveRoot()))[0]!))).length, entries);
  const grew = peak - baseline;
  assert.ok(grew < 32 * MB, `the import held ${(grew / MB).toFixed(1)} MB of buffers at its peak`);
  assert.deepEqual(await scratchEntries(), [], "its scratch folder is removed");
});

test("a refused archive leaves no scratch behind, from inspect or import", async (t) => {
  recordConsole(t);
  // Unpacked in full, then refused for what the store holds.
  const zip = zipSync({
    "manifest.json": manifest([{ serviceKey: "st1:pR:t1", dir: "r" }]),
    "archive/r/spl.csv": meterRows(64 * 1024, 2),
    "stores/spl-history.json": strToU8("{ not json"),
  });
  await assert.rejects(() => inspectArchive(zip), /spl-history\.json is unreadable/);
  assert.deepEqual(await scratchEntries(), []);
  await assert.rejects(() => importArchive(zip), /spl-history\.json is unreadable/);
  assert.deepEqual(await scratchEntries(), []);
  // Refused while it inflates.
  await assert.rejects(() => importArchive(zipSync({ "a.csv": new Uint8Array(16 * MB) })), /packs more tightly than any real one/);
  assert.deepEqual(await scratchEntries(), []);
});

test("a scratch folder an earlier run left behind is removed, and a recent one kept", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("log", "warn", "error");
  const stale = path.join(scratchRoot(), "archive-import-stale");
  const recent = path.join(scratchRoot(), "archive-import-recent");
  for (const dir of [stale, recent]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "1"), "x");
  }
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await fs.utimes(stale, twoHoursAgo, twoHoursAgo);

  await inspectArchive(zipSync({ "manifest.json": manifest([]) }));
  assert.deepEqual(await scratchEntries(), ["archive-import-recent"]);
  assert.ok(lines().includes("[archive] removed archive-import-stale, an earlier import's scratch folder left behind"), lines().join("\n"));
  await fs.rm(recent, { recursive: true });
});

async function backdate(dir: string): Promise<void> {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await fs.utimes(dir, twoHoursAgo, twoHoursAgo);
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

test("a scratch folder whose import is still running survives another import's sweep, however old its mtime", async (t) => {
  const said = recordConsole(t);
  // A folder's mtime does not move while files in its subfolders are written, so a long import looks stale.
  const live = await makeScratch();
  const abandoned = path.join(scratchRoot(), "archive-import-abandoned");
  await fs.mkdir(abandoned, { recursive: true });
  await backdate(live);
  await backdate(abandoned);

  const second = await makeScratch();
  assert.ok(await exists(live), "the running import's folder is still there");
  assert.ok(!(await exists(abandoned)), "a folder nobody here owns is swept by age");
  assert.ok(said.text("log").includes("[archive] removed archive-import-abandoned, an earlier import's scratch folder left behind"), said.text().join("\n"));
  assert.ok(!said.text().some((l) => l.includes(path.basename(live))), "nothing is said about the live one");

  // Finished: released, so a folder of that name left by a crash is swept like any other.
  assert.equal(await dropScratch(live), true);
  assert.ok(!(await exists(live)));
  await fs.mkdir(live);
  await backdate(live);
  await makeScratch().then(dropScratch);
  assert.ok(!(await exists(live)), "a finished folder's name is not owned for ever");
  await dropScratch(second);
  assert.deepEqual(await scratchEntries(), []);
});

test("a folder that could not be removed is released, so the next sweep takes it by age", async (t) => {
  recordConsole(t);
  const dir = await makeScratch();
  t.mock.method(fsp, "rm", async () => {
    throw new Error("EBUSY");
  });
  assert.equal(await dropScratch(dir), false);
  t.mock.restoreAll();
  await backdate(dir);
  await makeScratch().then(dropScratch);
  assert.ok(!(await exists(dir)), "released although its removal failed");
});

test("an import running over an hour keeps its scratch folder when a preview starts", async (t) => {
  recordConsole(t);
  const zip = zipSync({
    "manifest.json": manifest([{ serviceKey: "st1:pL:t1", dir: "long" }]),
    "archive/long/spl.csv": meterRows(4 * 1024, 3),
  });
  const original = fsp.readFile.bind(fsp);
  let preview: Promise<unknown> | null = null;
  // Part way through the write phase, the import's folder looks an hour old and a preview starts.
  t.mock.method(fsp, "readFile", async (...args: Parameters<typeof fsp.readFile>) => {
    const file = String(args[0]);
    if (preview === null && file.startsWith(scratchRoot())) {
      await backdate(path.dirname(file));
      preview = inspectArchive(zipSync({ "manifest.json": manifest([]) }));
      await preview;
    }
    return original(...args);
  });
  const res = await importArchive(zip);
  assert.ok(preview !== null, "the import read from its scratch folder");
  assert.deepEqual(res.added, ["st1:pL:t1"]);
  assert.deepEqual(res.rawFilesFailed, []);
  assert.deepEqual(await scratchEntries(), []);
});

test("a scratch folder that will not take an entry is this box's failure, not a bad zip", (t) => {
  recordConsole(t);
  const zip = zipSync({ "a.csv": strToU8("at\n") });
  assert.throws(() => unzipBounded(zip, path.join(scratchRoot(), "missing")), ArchiveScratchError);
});

test("a scratch area that cannot be written answers 503 naming it, on an [archive] line, with no path", async (t) => {
  const said = recordConsole(t);
  const lines = () => said.text("log", "warn", "error");
  await fs.mkdir(scratchRoot(), { recursive: true });
  await fs.chmod(scratchRoot(), 0o500);
  t.after(() => fs.chmod(scratchRoot(), 0o700));
  const zip = zipSync({ "manifest.json": manifest([]) });
  for (const route of ["/api/archive/inspect", "/api/archive/import"]) {
    const res = await callRoute(archiveRoutes, route, { method: "POST", raw: zip });
    assert.equal(res.status, 503, route);
    const body = res.body;
    assert.match(body, /could not unpack the archive to its scratch folder/);
    assert.doesNotMatch(body, /not a readable zip/);
    assert.ok(!body.includes(scratchRoot()), body);
  }
  assert.ok(lines().some((l) => l.startsWith("[archive] could not unpack the archive to its scratch folder: EACCES")), lines().join("\n"));
});
