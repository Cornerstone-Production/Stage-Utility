// A merge-mode archive import reads a service's CSV, unions it with the
// archive's copy and writes the result back. A row the recorder appended
// between that read and that write was written over. The import now holds the
// folders it writes; rows recorded meanwhile wait in memory and land after.
//
// The injection runs the real recorder entry point; fs is wrapped only to pick
// the moment. The row is given up to SETTLE_MS rather than awaited with flush(),
// which throws inside the import on a folder it holds.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("archive-hold-import-", { home: true });
const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { sampleArchive } = await import("./sample-archive.js");
const { serviceDirName, serviceDirPath } = await import("./archive-paths.js");
const { readArchiveRows } = await import("./archive-rows.js");

const KEY = "st1:pL:t1", DATE = "2026-10-04";
const SETTLE_MS = 50;
function record(planTitle: string) {
  return { serviceKey: KEY, serviceTypeId: "st1", serviceTypeName: "Sunday", planId: "p1", planTitle, seriesTitle: null,
    serviceDate: DATE, serviceTimeId: "t1", serviceTimeStartsAt: null, meterId: null, metricKey: null,
    startedAt: `${DATE}T09:00:00.000Z`, endedAt: null, items: [] } as never;
}
const ctx = { serviceKey: KEY, serviceDate: DATE };
const spl = (v: number) => sampleArchive.recordSpl(ctx, "i1", "Song", { dbA: v });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("a row recorded between a merge-mode import's read of a file and its write lands", async (t) => {
  captureConsole(t, "log", "warn");
  const dir = serviceDirPath(KEY, DATE);
  await splHistoryStore.upsert(record("Plan"));
  spl(80);
  spl(81);
  await sampleArchive.flush();
  const zip = await buildArchive(); // taken mid-service: 2 rows
  spl(82);
  spl(83); // recording goes on
  await sampleArchive.flush();
  await splHistoryStore.upsert(record("Plan (edited)")); // so the record differs and the mode applies
  const file = path.join(dir, "spl.csv");

  const realMkdir = fsp.mkdir, realRead = fsp.readFile;
  let armed = false, fired = false;
  (fsp as any).mkdir = async (p: unknown, ...r: unknown[]) => {
    if (String(p) === dir) armed = true; // the file loop's mkdir, right before it reads the file here
    return (realMkdir as any)(p, ...r);
  };
  (fsp as any).readFile = async (p: unknown, ...r: unknown[]) => {
    const out = await (realRead as any)(p, ...r);
    if (armed && !fired && String(p) === file) {
      fired = true;
      spl(84);
      await wait(SETTLE_MS);
    }
    return out;
  };
  syncBuiltinESMExports();
  try {
    await importArchive(zip, { mode: "merge" });
  } finally {
    (fsp as any).mkdir = realMkdir;
    (fsp as any).readFile = realRead;
    syncBuiltinESMExports();
  }
  await sampleArchive.flush();
  const rows = (await readArchiveRows(dir, "spl"))!;
  assert.ok(fired, "the hook never fired at the import's read");
  assert.deepEqual(rows.map((r) => r.dbA).sort(), ["80", "81", "82", "83", "84"], "row 84 was lost or a row doubled");
});

test("an import holds one service's folder at a time: another service's row lands while it writes the next", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const keys = ["st1:pX:t1", "st1:pY:t1"];
  for (const k of keys) {
    await splHistoryStore.upsert({ ...(record("Plan") as object), serviceKey: k } as never);
    sampleArchive.recordSpl({ serviceKey: k, serviceDate: DATE }, "i1", "Song", { dbA: 60 });
  }
  await sampleArchive.flush();
  const zip = await buildArchive();
  for (const k of keys) await splHistoryStore.upsert({ ...(record("Plan (edited)") as object), serviceKey: k } as never);

  const dirs = keys.map((k) => serviceDirPath(k, DATE));
  const realRename = fsp.rename;
  let firstDir = null as string | null;
  let landed = null as string[] | null;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    const dir = dirs.find((d) => String(to).startsWith(d + path.sep));
    if (dir && firstDir === null) firstDir = dir;
    if (dir && firstDir !== null && dir !== firstDir && landed === null) {
      // Writing the second service: the first one's folder is not held any more.
      const first = keys[dirs.indexOf(firstDir)]!;
      sampleArchive.recordSpl({ serviceKey: first, serviceDate: DATE }, "i1", "Song", { dbA: 61 });
      await Promise.race([sampleArchive.flush(path.basename(firstDir)), wait(SETTLE_MS)]);
      landed = ((await readArchiveRows(firstDir, "spl")) ?? []).map((r) => r.dbA!);
    }
    await (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  try {
    await importArchive(zip, { mode: "merge" });
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(landed, "the hook never fired");
  assert.ok(landed.includes("61"), "a service the import had finished with was still held while it wrote another");
});

// A reader told of the rows the import held (the Baptisms lane's push) that
// throws does not fail the import, whose files are in place by then: the
// result names it, for the Data archive panel to say a page may be stale.
test("a reader that cannot be told of rows an import held is named in its result, and the import completes", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  const dir = serviceDirPath(KEY, DATE);
  await splHistoryStore.upsert(record("Plan"));
  spl(90);
  await sampleArchive.flush();
  const zip = await buildArchive();
  spl(91);
  await sampleArchive.flush();
  await splHistoryStore.upsert(record("Plan (edited again)"));
  const off = sampleArchive.onHeldRowsWritten(() => {
    throw new Error("a reader that fails on purpose");
  });
  t.after(off);
  const file = path.join(dir, "spl.csv");
  const realRead = fsp.readFile;
  let fired = false;
  (fsp as any).readFile = async (p: unknown, ...r: unknown[]) => {
    const out = await (realRead as any)(p, ...r);
    if (!fired && String(p) === file && sampleArchive.isHeld(ctx)) {
      fired = true;
      spl(92); // parked: the import holds the folder
    }
    return out;
  };
  syncBuiltinESMExports();
  let result;
  try {
    result = await importArchive(zip, { mode: "merge" });
  } finally {
    (fsp as any).readFile = realRead;
    syncBuiltinESMExports();
  }
  await sampleArchive.flush();
  assert.ok(fired, "the hook never fired while the import held the folder");
  assert.deepEqual(result.readersNotTold, [`${serviceDirName(KEY, DATE)} (spl)`], lines.join("\n"));
  assert.ok((await readArchiveRows(dir, "spl"))!.some((r) => r.dbA === "92"), "the held row did not land");
  assert.match(lines.join("\n"), /telling a reader that rows a hold kept back were written failed: a reader that fails on purpose/);
});
