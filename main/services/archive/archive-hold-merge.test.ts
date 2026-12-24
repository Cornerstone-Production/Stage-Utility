// A History merge rewrites two service folders while the recorders may still be
// writing to them. A row that reached either folder after the merge read it was
// lost: in the source, deleted with the folder; in the target, written over by
// the rewrite. The archive now holds both folders for the whole merge, parks the
// rows recorded meanwhile in memory, and writes them when the merge lets go:
// the source's into the target, since the source folder is gone.
//
// Every injection below runs the real recorder entry point and the real merge;
// fs is wrapped only to pick the moment. A row is given up to SETTLE_MS to land
// rather than awaited with flush(): inside the merge, flush() on a folder it holds
// throws, since the hold it would wait for is waiting for this hook.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("archive-hold-merge-", { home: true });

const { sampleArchive } = await import("./sample-archive.js");
const { serviceDirPath } = await import("./archive-paths.js");
const { readArchiveRows } = await import("./archive-rows.js");
const { attendanceStore } = await import("../attendance-store.js");
const { mergeServiceRecords } = await import("../history-edit.js");
const { buildArchive, importArchive } = await import("./archive-bundle.js");
const { splRecorder } = await import("../spl-recorder.js");
const { mergingKeys } = await import("../service-recorder.js");
const { ServiceIsLiveError } = await import("../history-edit.js");

const DATE = "2026-08-09";
const HDR = "at,attendance,occupancy,rawAttendance";
const SETTLE_MS = 50;

function rec(key: string, startMin: number) {
  const t = (m: number) => new Date(Date.parse(`${DATE}T14:00:00.000Z`) + m * 60_000).toISOString();
  return {
    serviceKey: key, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday", seriesTitle: null,
    serviceDate: DATE, serviceTimeId: key, serviceTimeStartsAt: t(0), startedAt: t(startMin), serviceStartedAt: t(startMin),
    endedAt: t(startMin + 2),
    samples: [0, 1].map((i) => ({ t: t(startMin + i), attendance: 10 * i, occupancy: 10 * i })),
    attendanceBaseline: 0, totalAttendance: 10, peakAttendance: 10, peakOccupancy: 10, minOccupancy: 0, lastAttendance: 10, lastOccupancy: 10,
  } as never;
}

async function seed(key: string, file: string, lines: string[]) {
  const dir = serviceDirPath(key, DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, file), lines.join("\n") + "\n");
  return dir;
}
const count = async (dir: string, base: string) => (await readArchiveRows(dir, base))?.length ?? 0;
const exists = (p: string) => fsp.access(p).then(() => true, () => false);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Let a recorded row land if nothing holds it. */
const settle = () => wait(SETTLE_MS);

/** After the merge's first read of `file` returns, run `inject`, then go on. */
function afterRead(file: string, inject: () => Promise<void>): () => void {
  const real = fsp.readFile;
  let fired = false;
  (fsp as any).readFile = async (p: unknown, ...rest: unknown[]) => {
    const out = await (real as any)(p, ...rest);
    if (!fired && String(p) === file) {
      fired = true;
      await inject();
    }
    return out;
  };
  syncBuiltinESMExports();
  return () => {
    (fsp as any).readFile = real;
    syncBuiltinESMExports();
  };
}

async function pair(prefix: string) {
  const A = `${prefix}-src`, T = `${prefix}-tgt`;
  await attendanceStore.upsert(rec(T, 0));
  await attendanceStore.upsert(rec(A, 10));
  const aDir = await seed(A, "attendance.csv", [HDR, `${DATE}T14:10:00.000Z,0,0,0`, `${DATE}T14:11:00.000Z,10,10,10`]);
  const tDir = await seed(T, "attendance.csv", [HDR, `${DATE}T14:00:00.000Z,0,0,0`, `${DATE}T14:01:00.000Z,10,10,10`]);
  return { A, T, aDir, tDir };
}

test("a row recorded for the SOURCE after the merge read it lands in the target, and the source is not recreated", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, aDir, tDir } = await pair("g1");
  const undo = afterRead(path.join(aDir, "attendance.csv"), async () => {
    // What attendance-recorder.ts calls on its tick.
    sampleArchive.recordAttendance({ serviceKey: A, serviceDate: DATE }, { attendance: 99, occupancy: 99, rawAttendance: 99 });
    await settle();
  });
  try {
    await mergeServiceRecords(A, T);
  } finally {
    undo();
  }
  await sampleArchive.flush();
  const rows = (await readArchiveRows(tDir, "attendance")) ?? [];
  assert.equal(rows.length, 5, "the row recorded for the source mid-merge is in neither folder");
  assert.ok(rows.some((r) => r.attendance === "99"));
  assert.equal(await exists(aDir), false, "the merged-away source folder was recreated");
});

test("a row recorded for the TARGET after the merge read it is not written over", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, tDir } = await pair("g2");
  // The last moment before the rewritten file replaces the target's: after
  // every read of it, whichever the merge makes.
  const realRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to) === path.join(tDir, "attendance.csv")) {
      fired = true;
      sampleArchive.recordAttendance({ serviceKey: T, serviceDate: DATE }, { attendance: 77, occupancy: 77, rawAttendance: 77 });
      await settle();
    }
    await (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  try {
    await mergeServiceRecords(A, T);
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(fired, "the hook never fired");
  await sampleArchive.flush();
  const rows = (await readArchiveRows(tDir, "attendance")) ?? [];
  assert.equal(rows.length, 5, "the row recorded for the target mid-merge was overwritten");
  assert.ok(rows.some((r) => r.attendance === "77"));
});

test("a source row landing as the merge writes the TARGET's file still reaches the target", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, aDir, tDir } = await pair("g1l");
  const realRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    await (realRename as any)(from, to);
    if (!fired && String(to) === path.join(tDir, "attendance.csv")) {
      fired = true;
      sampleArchive.recordAttendance({ serviceKey: A, serviceDate: DATE }, { attendance: 98, occupancy: 98, rawAttendance: 98 });
      await settle();
    }
  };
  syncBuiltinESMExports();
  try {
    await mergeServiceRecords(A, T);
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  await sampleArchive.flush();
  assert.ok(fired, "the hook never fired");
  assert.equal(await count(tDir, "attendance"), 5, "the late source row was lost");
  assert.equal(await exists(aDir), false, "the merged-away source folder was recreated");
});

test("a source row recorded while the merge writes the records, after the raw rows moved, still reaches the target", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, aDir, tDir } = await pair("g1r");
  const realUpsert = attendanceStore.upsert.bind(attendanceStore);
  let fired = false;
  t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
    if (!fired && r.serviceKey === T) {
      fired = true;
      sampleArchive.recordAttendance({ serviceKey: A, serviceDate: DATE }, { attendance: 96, occupancy: 96, rawAttendance: 96 });
      await settle();
    }
    return realUpsert(r as never);
  });
  await mergeServiceRecords(A, T);
  await sampleArchive.flush();
  assert.ok(fired, "the hook never fired");
  assert.equal(await count(tDir, "attendance"), 5, "the source row recorded during the record legs was lost");
  assert.equal(await exists(aDir), false, "the merged-away source folder was recreated");
});

test("an archive import started during a merge waits for it, and both finish", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const A = "g1i-src", T = "g1i-tgt";
  await attendanceStore.upsert(rec(T, 0));
  await attendanceStore.upsert(rec(A, 10));
  const aDir = await seed(A, "attendance.csv", [HDR, `${DATE}T14:10:00.000Z,0,0,0`, `${DATE}T14:11:00.000Z,10,10,10`, `${DATE}T14:12:00.000Z,55,55,55`]);
  const zip = await buildArchive(); // A with 3 rows, 55 among them
  // This box later lost row 55 (say, restored from an older backup); the operator re-imports to get it back.
  await seed(A, "attendance.csv", [HDR, `${DATE}T14:10:00.000Z,0,0,0`, `${DATE}T14:11:00.000Z,10,10,10`]);
  const r = rec(A, 10) as any;
  r.planTitle = "Sunday (edited)";
  await attendanceStore.upsert(r);
  const tDir = await seed(T, "attendance.csv", [HDR, `${DATE}T14:00:00.000Z,0,0,0`, `${DATE}T14:01:00.000Z,10,10,10`]);
  let importing: Promise<unknown> | null = null;
  const undo = afterRead(path.join(aDir, "attendance.csv"), async () => {
    importing = importArchive(zip, { mode: "merge" });
    // An import that does not wait for the merge writes into A now, and the
    // merge then deletes it with the folder.
    await Promise.race([importing, wait(300)]);
  });
  try {
    await mergeServiceRecords(A, T);
  } finally {
    undo();
  }
  assert.ok(importing, "the hook never fired");
  const timedOut = Symbol("timed out");
  assert.notEqual(await Promise.race([importing, wait(5_000).then(() => timedOut)]), timedOut, "the import never finished");
  await sampleArchive.flush();
  // The import ran after the merge, so it brought A back from the archive: 55
  // is there once, in whichever folder now holds it.
  const both = [...((await readArchiveRows(tDir, "attendance")) ?? []), ...((await readArchiveRows(aDir, "attendance")) ?? [])];
  assert.equal(both.filter((x) => x.attendance === "55").length, 1, "row 55 the import wrote was lost or doubled");
});

test("a merge naming a live service takes no hold, closes no writer and marks no key", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, aDir } = await pair("live");
  // A writer open on the live service, as its recorder leaves one.
  sampleArchive.recordAttendance({ serviceKey: A, serviceDate: DATE }, { attendance: 5, occupancy: 5, rawAttendance: 5 });
  await sampleArchive.flush();
  const marked: string[][] = [];
  t.mock.method(splRecorder, "isRecording", (k: string) => {
    marked.push(mergingKeys());
    return k === A;
  });
  const holds = t.mock.method(sampleArchive, "withHold");
  const closes = t.mock.method(sampleArchive, "closeService");
  await assert.rejects(mergeServiceRecords(A, T), ServiceIsLiveError);
  assert.equal(holds.mock.callCount(), 0, "a merge that was refused took a hold");
  assert.equal(closes.mock.callCount(), 0, "a merge that was refused closed the live service's writers");
  assert.ok(marked.length > 0, "setup: the live check never ran");
  assert.deepEqual(marked.flat(), [], "a merge that was refused marked a key against the recorders");
  assert.equal(await count(aDir, "attendance"), 3, "the live service's rows moved");
});

test("a service that comes live during the merge's checks is refused before the hold", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, aDir } = await pair("late-live");
  let live = false;
  t.mock.method(splRecorder, "isRecording", (k: string) => live && k === A);
  const realGet = attendanceStore.get.bind(attendanceStore);
  // The target's second read is identityOf's, after assertEditable's live check.
  let reads = 0;
  t.mock.method(attendanceStore, "get", async (k: string) => {
    if (k === T && ++reads === 2) live = true;
    return realGet(k);
  });
  const holds = t.mock.method(sampleArchive, "withHold");
  await assert.rejects(mergeServiceRecords(A, T), ServiceIsLiveError, "merged a service that came live during the checks");
  assert.equal(holds.mock.callCount(), 0);
  assert.equal(await count(aDir, "attendance"), 2);
});

test("once the raw rows have moved, a source row is written to the target at once, not held to the end of the merge", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, tDir } = await pair("through");
  const realUpsert = attendanceStore.upsert.bind(attendanceStore);
  let onDisk = -1;
  t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
    if (onDisk < 0 && r.serviceKey === T) {
      sampleArchive.recordAttendance({ serviceKey: A, serviceDate: DATE }, { attendance: 95, occupancy: 95, rawAttendance: 95 });
      const deadline = Date.now() + 2_000;
      do {
        await settle();
        onDisk = await count(tDir, "attendance");
      } while (onDisk < 5 && Date.now() < deadline);
    }
    return realUpsert(r as never);
  });
  await mergeServiceRecords(A, T);
  assert.equal(onDisk, 5, "the source row waited in memory for the record legs");
});

// The record legs hold the folders still, but write every row at once: a read
// (the Baptisms lane, flushWithin) has nothing to wait for, and waited its
// whole bound for the merge to end.
test("once the raw rows have moved, a read of either folder waits only for its rows, not for the merge", async (t) => {
  const lines = captureConsole(t, "log", "warn");
  const { A, T, tDir } = await pair("readthrough");
  const realUpsert = attendanceStore.upsert.bind(attendanceStore);
  let reached!: () => void;
  const atLegs = new Promise<void>((resolve) => (reached = resolve));
  let go!: () => void;
  const going = new Promise<void>((resolve) => (go = resolve));
  let fired = false;
  t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
    if (!fired && r.serviceKey === T) {
      fired = true;
      reached();
      await going;
    }
    return realUpsert(r as never);
  });
  const merging = mergeServiceRecords(A, T);
  t.after(() => go());
  await atLegs;
  // As a page's read would come, from outside the merge.
  sampleArchive.recordAttendance({ serviceKey: T, serviceDate: DATE }, { attendance: 96, occupancy: 96, rawAttendance: 96 });
  const read = await sampleArchive.flushWithin(path.basename(tDir), 1_000);
  assert.equal(read, true, "the read waited out its bound for a merge already through with the raw files");
  assert.equal(await count(tDir, "attendance"), 5, "the row was not on disk when the read went ahead");
  assert.ok(!lines.some((l) => l.includes("a read waited")), "a read was said to have waited");
  go();
  await merging;
});

test("a read that began while the merge read its files goes ahead once the raw rows have moved", async (t) => {
  captureConsole(t, "log", "warn");
  const { A, T, aDir, tDir } = await pair("readwait");
  const realUpsert = attendanceStore.upsert.bind(attendanceStore);
  let go!: () => void;
  const going = new Promise<void>((resolve) => (go = resolve));
  let fired = false;
  t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
    if (!fired && r.serviceKey === T) {
      fired = true;
      await going;
    }
    return realUpsert(r as never);
  });
  t.after(() => go());
  let readNow!: () => void;
  const atRead = new Promise<void>((resolve) => (readNow = resolve));
  const undo = afterRead(path.join(aDir, "attendance.csv"), async () => {
    sampleArchive.recordAttendance({ serviceKey: T, serviceDate: DATE }, { attendance: 97, occupancy: 97, rawAttendance: 97 });
    readNow();
    await new Promise<void>((resolve) => setImmediate(resolve)); // the read starts while the merge is still reading
  });
  t.after(undo);
  const merging = mergeServiceRecords(A, T);
  await atRead;
  // From outside the merge, as a page's read comes.
  const reading = sampleArchive.flushWithin(path.basename(tDir), 1_500);
  for (let i = 0; i < 200 && !fired; i++) await settle();
  assert.ok(fired, "setup: the merge never reached its records");
  assert.equal(await reading, true, "the read went on waiting for a merge through with the raw files");
  assert.equal(await count(tDir, "attendance"), 5);
  go();
  await merging;
});

test("a baptism rebuild reads rows still on their way to disk", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const { rebuildServiceBaptisms } = await import("../history-edit.js");
  const K = "rebuild-queued";
  await attendanceStore.upsert(rec(K, 0));
  // An append the disk is slow to finish: without the flush the rebuild reads the folder before it lands.
  const realAppend = fsp.appendFile;
  (fsp as any).appendFile = async (...args: unknown[]) => {
    await wait(100);
    return (realAppend as any)(...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (fsp as any).appendFile = realAppend;
    syncBuiltinESMExports();
  });
  const press = (event: "start" | "finish", at: string) =>
    sampleArchive.recordBaptism(
      { serviceKey: K, serviceDate: DATE },
      { event, mode: "grouped", phase: "testimony", personNumber: 1, baptismIndex: 0, segmentMs: 0, itemId: null, item: null, detail: "" } as never,
      at,
    );
  press("start", `${DATE}T14:05:00.000Z`);
  press("finish", `${DATE}T14:06:00.000Z`);
  const out = await rebuildServiceBaptisms(K);
  assert.equal(out.rows, 2, "the rebuild read the folder before the queued rows landed");
});

for (const [label, date] of [["an empty", ""], ["a null", null]] as const) {
  test(`a merge whose source has ${label} service date merges the records and leaves both raw folders as they were`, async (t) => {
    const lines = captureConsole(t, "log", "warn");
    const { A, T, aDir, tDir } = await pair(`nd-${label.split(" ")[1]}`);
    await attendanceStore.upsert({ ...(rec(A, 10) as object), serviceDate: date } as never);
    const outcome = await mergeServiceRecords(A, T);
    assert.deepEqual(outcome, { merged: ["attendance"], moved: [], archivesMoved: false, itemTimeEditsDropped: [], ownItemTimeEditsDropped: [], readersNotTold: [] });
    assert.equal(await attendanceStore.get(A), null, "the source record was kept");
    const merged = (await attendanceStore.get(T)) as unknown as { samples: unknown[] } | null;
    assert.equal(merged?.samples.length, 4, "the target record does not hold both sides' samples");
    await sampleArchive.flush();
    assert.equal(await count(aDir, "attendance"), 2, "the source's raw rows were moved or lost");
    assert.equal(await count(tDir, "attendance"), 2, "the target's raw rows changed");
    assert.equal(lines.filter((l) => l.includes("no service date on one side")).length, 1, lines.join("\n"));
  });
}

// KNOWN LIMITATION, pinned red and skipped. A merge stopped after it moved the
// source's raw files into the target leaves the source's record with no raw
// folder. An import of an older archive that holds the source writes back any raw
// file this install lacks, so the source's rows return, and pressing Merge again
// moves them into the target a second time (mergeInto does not de-duplicate).
test(
  "a merge stopped after its raw step, then an older archive imported, then merged again, holds each source row in the target once",
  {
    skip: "accepted limitation of the hold PR; closed by the archive rewrite's step 3 (an import leaves out the source of an unfinished merge); remove the skip in that step",
  },
  async (t) => {
    captureConsole(t, "log", "warn", "error");
    const { A, T, aDir, tDir } = await pair("stopimp");
    const zip = await buildArchive(); // holds A, with its two rows
    // The merge stops at its first record leg, after the raw rows moved: A's record stays.
    const realUpsert = attendanceStore.upsert.bind(attendanceStore);
    const stop = t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
      if (r.serviceKey === T) throw new Error("disk full");
      return realUpsert(r as never);
    });
    await assert.rejects(mergeServiceRecords(A, T));
    stop.mock.restore();
    assert.equal(await exists(aDir), false, "setup: the stopped merge left the source's raw folder");
    assert.ok(await attendanceStore.get(A), "setup: the stopped merge dropped the source's record");
    await importArchive(zip, { mode: "merge" });
    await mergeServiceRecords(A, T);
    await sampleArchive.flush();
    const rows = (await readArchiveRows(tDir, "attendance")) ?? [];
    for (const at of ["14:10:00", "14:11:00"]) {
      assert.equal(rows.filter((x) => String(x.at).includes(`T${at}`)).length, 1, `the source's ${at} row is in the target more than once`);
    }
  },
);
