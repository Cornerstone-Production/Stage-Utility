// The hold itself: what a folder held by a merge or an import does with the
// rows recorded meanwhile. Real recorder entry points and the real withHold and
// mergeInto; fs is wrapped only to keep a merge open, and holdLimits is set
// small so the 30 s line runs without waiting. What stops a merge or an import
// at its deadline is archive-hold-deadline.test.ts.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { recordConsole } from "../fixtures/console-record.js";

tempDataDir("sample-archive-hold-");

const { sampleArchive, holdLimits, exitLimits } = await import("./sample-archive.js");
const { serviceDirName, serviceDirPath } = await import("./archive-paths.js");
const { rolledFiles } = await import("./archive-rows.js");
const { encodeRow, parseRows } = await import("../csv.js");

const DATE = "2026-09-13";
const HDR = "at,attendance,occupancy,rawAttendance";
const ctxOf = (serviceKey: string) => ({ serviceKey, serviceDate: DATE });
const folderOf = (key: string) => serviceDirName(key, DATE);
const att = (key: string, n: number) => sampleArchive.recordAttendance(ctxOf(key), { attendance: n, occupancy: n, rawAttendance: n });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pending = Symbol("pending");
const stillPending = async (p: Promise<unknown>) => (await Promise.race([p.then(() => "settled"), wait(30).then(() => pending)])) === pending;

/** The attendance values in one folder, in file order (by number, as every reader walks them). */
async function values(key: string): Promise<string[]> {
  const dir = serviceDirPath(key, DATE);
  const out: string[] = [];
  for (const name of await rolledFiles(dir, "attendance")) {
    out.push(...parseRows(await fsp.readFile(path.join(dir, name), "utf8")).slice(1).map((r) => r[1]!));
  }
  return out;
}

async function seed(key: string, lines: string[]) {
  const dir = serviceDirPath(key, DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "attendance.csv"), [HDR, ...lines].join("\n") + "\n");
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** Stop the merge at its first read of `file` until the gate opens. */
function pauseAtRead(file: string, g: { opened: Promise<void> }, then?: () => never) {
  const real = fsp.readFile;
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let fired = false;
  (fsp as any).readFile = async (p: unknown, ...rest: unknown[]) => {
    if (!fired && String(p) === file) {
      fired = true;
      reached();
      await g.opened;
      if (then) then();
    }
    return (real as any)(p, ...rest);
  };
  syncBuiltinESMExports();
  return {
    arrived,
    undo: () => {
      (fsp as any).readFile = real;
      syncBuiltinESMExports();
    },
  };
}

test("rows recorded through a long merge all land in the target, in the order they were recorded", async (t) => {
  recordConsole(t);
  const A = "order-src", T = "order-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const g = gate();
  const paused = pauseAtRead(path.join(serviceDirPath(A, DATE), "attendance.csv"), g);
  const merging = sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  try {
    await paused.arrived;
    for (const [key, n] of [[T, 10], [A, 11], [T, 12], [A, 13], [A, 14], [T, 15]] as const) att(key, n);
    assert.ok(await stillPending(sampleArchive.flush(folderOf(T))), "flush did not wait for the hold");
    g.open();
    await merging;
  } finally {
    paused.undo();
  }
  await sampleArchive.flush(folderOf(T));
  const got = await values(T);
  // T's own file, the parked rows after what it held, then A's file under its new number.
  assert.deepEqual(got, ["2", "10", "11", "12", "13", "14", "15", "1"], "parked rows missing or out of order");
  assert.deepEqual(await values(A), [], "the merged-away source folder was recreated");
});

// A Baptisms lane read that would not wait for the hold showed the folder
// without the presses held back; the timer pushes the lane again when they are
// written. Presses of a merged-away service were said only under the service
// they were written into, which is not the one the timer shows.
test("rows held for a merged-away service are said as written under the service they were recorded for too", async (t) => {
  recordConsole(t);
  const A = "said-src", T = "said-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const said: string[] = [];
  const off = sampleArchive.onHeldRowsWritten((ctx, base) => said.push(`${ctx.serviceKey} ${base}`));
  t.after(off);
  const g = gate();
  const paused = pauseAtRead(path.join(serviceDirPath(A, DATE), "attendance.csv"), g);
  const merging = sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  try {
    await paused.arrived;
    att(A, 71);
    g.open();
    await merging;
  } finally {
    paused.undo();
  }
  assert.deepEqual(said.sort(), ["said-src attendance", "said-tgt attendance"]);
  await sampleArchive.flush();
  assert.deepEqual(await values(T), ["2", "71", "1"]);
});

test("a merge reads each of the target's files once", async (t) => {
  recordConsole(t);
  const A = "once-src", T = "once-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const file = path.join(serviceDirPath(T, DATE), "attendance.csv");
  const real = fsp.readFile;
  let reads = 0;
  (fsp as any).readFile = async (p: unknown, ...rest: unknown[]) => {
    if (String(p) === file) reads++;
    return (real as any)(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  } finally {
    (fsp as any).readFile = real;
    syncBuiltinESMExports();
  }
  assert.equal(reads, 1);
  await sampleArchive.flush();
  assert.deepEqual(await values(T), ["2", "1"]);
});

test("a merge that throws lets go of its folders, and the rows it held are written where they were recorded", async (t) => {
  recordConsole(t);
  const A = "throw-src", T = "throw-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const g = gate();
  const failure = Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  const paused = pauseAtRead(path.join(serviceDirPath(A, DATE), "attendance.csv"), g, () => {
    throw failure;
  });
  const merging = sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  try {
    await paused.arrived;
    att(A, 21);
    att(T, 22);
    g.open();
    await assert.rejects(merging, /EIO/, "the failure was not the caller's");
  } finally {
    paused.undo();
  }
  const timedOut = Symbol("timed out");
  assert.notEqual(await Promise.race([sampleArchive.flush(), wait(2_000).then(() => timedOut)]), timedOut, "the hold was never released");
  assert.deepEqual(await values(A), ["1", "21"], "the source's held row was lost, or moved by a merge that did not happen");
  assert.deepEqual(await values(T), ["2", "22"]);
});

test("a hold still open after warnAfterMs says how many rows are waiting", async (t) => {
  const heard = recordConsole(t);
  const saved = { ...holdLimits };
  holdLimits.warnAfterMs = 20;
  t.after(() => Object.assign(holdLimits, saved));
  const K = "slow";
  await sampleArchive.withHold([folderOf(K)], async () => {
    att(K, 1);
    att(K, 2);
    await wait(80);
  });
  await sampleArchive.flush(folderOf(K));
  const text = heard.text("warn", "log").join("\n");
  assert.match(text, /has been held by a merge or import for 0 s; 2 row\(s\) recorded since are waiting in memory/);
  assert.match(text, /writing 2 row\(s\) recorded while a merge or import held it, the oldest after \d+\.\d s\./);
  assert.deepEqual(await values(K), ["1", "2"]);
});

test("a hold with nothing recorded in it writes nothing and says nothing", async (t) => {
  const heard = recordConsole(t);
  await sampleArchive.withHold([folderOf("quiet")], async () => {});
  // Nothing said at any level, which takes in the warn and log this test was written for.
  assert.deepEqual(heard.text(), []);
});

/** Hold `run` at the first call of fs[fn] on `target` until the gate opens. */
function pauseAt(fn: "readFile" | "mkdir" | "rename" | "rmdir", target: string, g: { opened: Promise<void> }) {
  const real = (fsp as any)[fn];
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let fired = false;
  (fsp as any)[fn] = async (...args: unknown[]) => {
    const at = String(fn === "rename" ? args[1] : args[0]);
    if (!(!fired && at === target)) return real(...args);
    fired = true;
    reached();
    await g.opened;
    return real(...args);
  };
  syncBuiltinESMExports();
  return {
    arrived,
    undo: () => {
      (fsp as any)[fn] = real;
      syncBuiltinESMExports();
    },
  };
}

/** The attendance files in one folder. */
const attendanceFiles = async (key: string) =>
  (await fsp.readdir(serviceDirPath(key, DATE)).catch(() => [] as string[])).filter((n) => n.startsWith("attendance")).sort();

for (const [where, fn, file] of [
  ["still reading", "readFile", "src"],
  ["between its reads and its first write", "mkdir", "tgtDir"],
  ["moving a file into the target", "rename", "tgt"],
  ["removing the merged-away folder", "rmdir", "srcDir"],
] as const) {
  // Only the wait for the merge to let go is shortened. The writes are slow
  // (80 ms each) and the event loop stalls once while they run, as on a loaded
  // CI runner: a way out that stopped waiting while rows were still landing,
  // or judged them by a timer, fails here on the rows on disk.
  test(`on the way out, a merge ${where} leaves no row it held unwritten`, async (t) => {
    const heard = recordConsole(t);
    const savedExit = { ...exitLimits };
    exitLimits.holdWaitMs = 50;
    t.after(() => Object.assign(exitLimits, savedExit));
    const A = `exit-${fn}-src`, T = `exit-${fn}-tgt`;
    await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
    await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
    slowWrites(t, 80, 300);
    const target =
      file === "src" ? path.join(serviceDirPath(A, DATE), "attendance.csv")
      : file === "tgt" ? path.join(serviceDirPath(T, DATE), "attendance.101.csv")
      : file === "tgtDir" ? serviceDirPath(T, DATE)
      : serviceDirPath(A, DATE);
    const g = gate();
    const paused = pauseAt(fn, target, g);
    // Held twice, as a History merge holds them (mergeServiceRecords, then mergeInto).
    // A stop answers the caller at once: `work` is the merge itself, which ends later.
    let work: Promise<unknown> = Promise.resolve();
    const merging = sampleArchive
      .withHold([folderOf(A), folderOf(T)], () => (work = sampleArchive.mergeInto(ctxOf(A), ctxOf(T))))
      .then(() => "merged", (err: unknown) => err);
    try {
      await paused.arrived;
      att(A, 61);
      att(T, 62);
      assert.equal((await sampleArchive.settleForExit()).unwrittenRows, 0, heard.text("log", "warn", "error").join("\n"));
      // Before the stuck call returns, as on a real exit: every row is on disk.
      const onDisk = [...(await values(A)), ...(await values(T))];
      assert.ok(onDisk.includes("61") && onDisk.includes("62"), `a held row was not written on the way out: ${onDisk.join(",")}`);
      // Recorded after the way out let go and before the process exits, and
      // on disk before the stuck call lands.
      att(A, 63);
      att(T, 64);
      await sampleArchive.flush();
      g.open();
      await merging;
      await work.catch(() => undefined); // a merge moving a file goes on to remove the source's folder
    } finally {
      g.open();
      paused.undo();
    }
    await sampleArchive.flush();
    // Whatever the stuck call did after, each row is still there once, in a file a reader reads.
    const all = [...(await values(A)), ...(await values(T))];
    assert.equal(all.filter((v) => v === "61").length, 1, `row 61: ${all.join(",")}`);
    assert.equal(all.filter((v) => v === "62").length, 1, `row 62: ${all.join(",")}`);
    assert.equal(all.filter((v) => v === "63").length, 1, `row 63, recorded after the way out let go: ${all.join(",")}`);
    assert.equal(all.filter((v) => v === "64").length, 1, `row 64, recorded after the way out let go: ${all.join(",")}`);
    if (fn === "rename") assert.ok((await attendanceFiles(T)).includes("attendance.2.csv"), "the rows of a file being replaced were not written beside it");
  });
}

// The rows of a file on its way in are written under the first free number, and with every
// number below it taken that is the file's own: it would land over them.
test("on the way out, a held row is not written under the name a stuck move is about to take", async (t) => {
  recordConsole(t);
  const savedExit = { ...exitLimits };
  exitLimits.holdWaitMs = 50;
  t.after(() => Object.assign(exitLimits, savedExit));
  const A = "taken-src", T = "taken-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  for (let n = 2; n <= 100; n++) await fsp.writeFile(path.join(serviceDirPath(T, DATE), `attendance.${n}.csv`), `${HDR}\n`);
  const g = gate();
  const paused = pauseAt("rename", path.join(serviceDirPath(T, DATE), "attendance.101.csv"), g);
  let work: Promise<unknown> = Promise.resolve();
  const merging = sampleArchive
    .withHold([folderOf(A), folderOf(T)], () => (work = sampleArchive.mergeInto(ctxOf(A), ctxOf(T))))
    .then(() => "merged", (err: unknown) => err);
  try {
    await paused.arrived;
    att(T, 62);
    await sampleArchive.settleForExit();
    await sampleArchive.flush();
  } finally {
    g.open();
    paused.undo();
  }
  await merging;
  await work.catch(() => undefined);
  assert.deepEqual((await values(T)).sort(), ["1", "2", "62"]);
});

// A hold stuck for a day parks about 100,000 rows of one source. Grouped by
// copying the group per row, writing them beside took minutes, far past the
// way out's few seconds; the bound here is generous so load cannot flake it.
test("on the way out, 200,000 rows held behind a file being moved in are written beside it in seconds", { timeout: 120_000 }, async (t) => {
  recordConsole(t);
  const savedExit = { ...exitLimits };
  exitLimits.holdWaitMs = 50;
  t.after(() => Object.assign(exitLimits, savedExit));
  const A = "many-src", T = "many-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const g = gate();
  const paused = pauseAt("rename", path.join(serviceDirPath(T, DATE), "attendance.101.csv"), g);
  const merging = sampleArchive
    .withHold([folderOf(A), folderOf(T)], () => sampleArchive.mergeInto(ctxOf(A), ctxOf(T)))
    .then(() => "merged", (err: unknown) => err);
  const N = 200_000;
  try {
    await paused.arrived;
    for (let i = 0; i < N; i++) att(T, 1000 + i);
    // Timed to the last row on disk rather than by the way out's own 3 s wait
    // (set short here), so a loaded machine cannot turn this red.
    const started = performance.now();
    await sampleArchive.settleForExit();
    await sampleArchive.flush();
    const ms = performance.now() - started;
    assert.ok(ms < 10_000, `writing ${N} held rows beside the file took ${Math.round(ms)} ms`);
  } finally {
    g.open();
    paused.undo();
  }
  await merging;
  const beside = parseRows(await fsp.readFile(path.join(serviceDirPath(T, DATE), "attendance.2.csv"), "utf8")).slice(1);
  assert.equal(beside.length, N);
  assert.deepEqual([beside[0]![1], beside[N - 1]![1]], ["1000", String(1000 + N - 1)], "held rows were reordered");
});

/** Wrap every appendFile with `wrap` for the rest of the test. */
function wrapAppend(t: { after: (fn: () => void) => void }, wrap: (real: typeof fsp.appendFile) => typeof fsp.appendFile) {
  const real = fsp.appendFile;
  (fsp as any).appendFile = wrap(real);
  syncBuiltinESMExports();
  t.after(() => {
    (fsp as any).appendFile = real;
    syncBuiltinESMExports();
  });
}

/** Block the event loop for `ms`, as a busy server can. */
function stallLoop(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Every appendFile and writeFile takes `ms` more, and the first stalls the event loop for `stallMs` once it is under way. */
function slowWrites(t: { after: (fn: () => void) => void }, ms: number, stallMs: number) {
  let stalled = false;
  for (const name of ["appendFile", "writeFile"] as const) {
    const real = fsp[name] as (...args: unknown[]) => Promise<void>;
    (fsp as any)[name] = async (...args: unknown[]) => {
      await wait(ms);
      const write = real(...args);
      if (!stalled) {
        stalled = true;
        stallLoop(stallMs);
      }
      return write;
    };
    t.after(() => {
      (fsp as any)[name] = real;
      syncBuiltinESMExports();
    });
  }
  syncBuiltinESMExports();
}

// The event loop was busy past the write limit while the writes finished: a
// timer then runs before the writes' own callbacks, and the way out once said
// rows "may be lost" that were on disk. What it says now is counted from what
// each write answered, and quiet time is counted while the process runs.
test("on the way out, a stalled event loop is not taken for a disk that does not answer", { timeout: 30_000 }, async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const savedExit = { ...exitLimits };
  exitLimits.holdWaitMs = 50;
  t.after(() => Object.assign(exitLimits, savedExit));
  const A = "exit-stalled";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  // A merge still reading, which will not let go.
  void sampleArchive.withHold([folderOf(A)], () => new Promise(() => {})).catch(() => undefined);
  for (const n of [71, 72, 73]) att(A, n);
  let stalled = false;
  wrapAppend(t, (real) => ((...args: Parameters<typeof real>) => {
    const write = real(...args);
    if (!stalled) {
      stalled = true;
      stallLoop(6_500); // past writeStallMs, 5 s
    }
    return write;
  }) as typeof real);
  const report = await sampleArchive.settleForExit();
  assert.doesNotMatch(lines().join("\n"), /may be lost|not confirmed/, lines().join("\n"));
  assert.deepEqual([report.held, report.heldWritten, report.unwrittenRows], [3, 3, 0], lines().join("\n"));
  assert.deepEqual((await values(A)).slice(1), ["71", "72", "73"]);
});

// Nothing held, and a write slower than the old 3 s for every step of the way
// out: the rows are waited for, and no line speaks of a held folder.
test("on the way out with nothing held, a slow write is waited for and nothing is said about holds", { timeout: 30_000 }, async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const B = "exit-slow-unheld";
  await seed(B, []); // the header is there, so the row is one append
  wrapAppend(t, (real) => (async (...args: Parameters<typeof real>) => {
    await wait(3_200);
    return real(...args);
  }) as typeof real);
  att(B, 81);
  const report = await sampleArchive.settleForExit();
  assert.doesNotMatch(lines().join("\n"), /still held|may be lost|not confirmed/, lines().join("\n"));
  assert.deepEqual([report.held, report.unwrittenRows], [0, 0], lines().join("\n"));
  assert.deepEqual(await values(B), ["81"]);
});

// A row recorded while the way out waits (a baptism press, an automation
// event, a tick already under way) is waited for too. The way out once waited
// for the queues as they were when it began, gave up 0.3 s into a 12 s budget,
// and said the disk had refused a row it never answered for.
test("on the way out, a row recorded while it waits on a slow disk is waited for too", { timeout: 30_000 }, async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const B = "exit-late-row";
  await seed(B, []);
  wrapAppend(t, (real) => (async (...args: Parameters<typeof real>) => {
    await wait(300);
    return real(...args);
  }) as typeof real);
  att(B, 1);
  const settling = sampleArchive.settleForExit();
  await wait(100);
  att(B, 2);
  const report = await settling;
  assert.deepEqual([report.unwrittenRows, report.bound], [0, null], lines().join("\n"));
  assert.doesNotMatch(lines().join("\n"), /refused|not confirmed/, lines().join("\n"));
  assert.deepEqual(sampleArchive.keepUnwritten(), { rows: 0, kept: false });
  assert.deepEqual(await values(B), ["1", "2"]);
});

// A disk that refuses a row answers at once: the way out does not wait out the
// stall for it, says the disk refused it, and keeps it. A refused write counted
// as landed would be reported written, and never kept.
test("on the way out, a row the disk refuses is said as refused and kept", { timeout: 30_000 }, async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const B = "exit-refused";
  await seed(B, []);
  wrapAppend(t, () => (async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  }) as typeof fsp.appendFile);
  att(B, 1);
  const report = await sampleArchive.settleForExit();
  assert.deepEqual([report.unwrittenRows, report.bound], [1, null], lines().join("\n"));
  assert.ok(report.seconds * 1000 < exitLimits.writeStallMs, `waited ${report.seconds} s for a row already refused`);
  assert.match(lines().join("\n"), /\[archive\] on the way out: 1 row\(s\) queued were not confirmed written after \d+(\.\d)? s: the disk refused them, as the lines above say: 2026-09-13_exit-refused \(1\)\./, lines().join("\n"));
  assert.deepEqual(sampleArchive.keepUnwritten(), { rows: 1, kept: true });
  assert.equal((await fsp.readFile(keptFile(), "utf8")).trim().split("\n").length, 1);
  await fsp.rm(keptFile());
});

// A merge or import that takes a folder after the way out has begun keeps the
// rows recorded for it in memory: they are not on disk, and the way out says so
// and keeps them (keepUnwritten) rather than counting them written.
test("on the way out, rows parked by a hold taken after it began are reported unwritten", { timeout: 30_000 }, async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const B = "exit-late-hold";
  const g = gate();
  t.after(() => g.open()); // let the hold go, so no later flush waits on it
  const settling = sampleArchive.settleForExit();
  const merging = sampleArchive.withHold([folderOf(B)], () => g.opened).catch(() => undefined);
  t.after(() => merging);
  att(B, 91);
  const report = await settling;
  assert.deepEqual([report.unwrittenRows, report.unwritten], [1, [{ folder: folderOf(B), rows: 1 }]], lines().join("\n"));
  assert.match(lines().join("\n"), /not confirmed written after \d+(\.\d)? s: a merge or import that began on the way out holds them: 2026-09-13_exit-late-hold \(1\)\./);
  const kept = sampleArchive.keepUnwritten();
  assert.deepEqual(kept, { rows: 1, kept: true });
  assert.match(await fsp.readFile(keptFile(), "utf8"), /"row":\["[^"]+","91","91","91"\]/);
  // Its folder was never made, so the next start makes it and writes the row.
  assert.match(await fsp.readFile(keptFile(), "utf8"), /"folderExisted":false/);
  await fsp.rm(keptFile());
});

// The rows a way out could not write, kept in exitRowsFile, are written on the
// next start, and recovering is safe to run again: a row already on disk (a
// write the last process did not see land, or a recovery cut short) is not
// written twice, and a line that does not read keeps the file, renamed.
const keptLine = (key: string, n: number) =>
  JSON.stringify({ serviceKey: key, serviceDate: DATE, base: "attendance", headers: HDR.split(","), row: [`${DATE}T15:00:0${n}.000Z`, String(n), String(n), String(n)] }) + "\n";
const keptFile = () => path.join(process.env.STAGE_UTILITY_DATA!, "archive-exit-rows.jsonl");

test("recovering kept rows writes only those not already on disk, then removes the file", async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const K = "kept-half";
  // As a recovery cut short after its first row: row 1 is on disk already.
  await seed(K, [`${DATE}T15:00:01.000Z,1,1,1`]);
  await fsp.writeFile(keptFile(), keptLine(K, 1) + keptLine(K, 2) + keptLine(K, 3));
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.alreadyOnDisk, r.failed, r.unreadable], [2, 1, 0, 0], lines().join("\n"));
  assert.deepEqual(await values(K), ["1", "2", "3"]);
  assert.equal(await fsp.stat(keptFile()).catch(() => null), null, "the file was left after its rows were written");
  assert.match(lines().join("\n"), /\[archive\] recovered 2 row\(s\) left from the last shutdown; 1 more were already on disk\./);
  // Run again over the same rows (a start cut short before the file was removed): nothing doubles.
  await fsp.writeFile(keptFile(), keptLine(K, 1) + keptLine(K, 2) + keptLine(K, 3));
  const again = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([again.recovered, again.alreadyOnDisk], [0, 3]);
  assert.deepEqual(await values(K), ["1", "2", "3"]);
});

test("a kept file with a torn last line writes what reads and is kept aside, renamed", async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const K = "kept-torn";
  await fsp.writeFile(keptFile(), keptLine(K, 1) + keptLine(K, 2) + keptLine(K, 3).slice(0, 20));
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.unreadable], [2, 1], lines().join("\n"));
  assert.deepEqual(await values(K), ["1", "2"]);
  assert.equal(await fsp.stat(keptFile()).catch(() => null), null);
  const aside = path.join(process.env.STAGE_UTILITY_DATA!, r.keptAs!);
  // Only the line not written: the two that were are on disk, not set aside too.
  assert.equal(await fsp.readFile(aside, "utf8"), keptLine(K, 3).slice(0, 20) + "\n");
  assert.match(lines().join("\n"), /\[archive\] archive-exit-rows\.jsonl: 1 line\(s\) could not be read and were not written; they are kept in archive-exit-rows\.unreadable-\d+\.jsonl\./);
  await fsp.rm(aside);
});

test("kept rows that cannot be written now leave the file for the next start", async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const K = "kept-failing";
  await seed(K, []);
  await fsp.writeFile(keptFile(), keptLine(K, 1) + keptLine(K, 2));
  const real = fsp.appendFile;
  (fsp as any).appendFile = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = await sampleArchive.recoverExitRows();
  } finally {
    (fsp as any).appendFile = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual([r.recovered, r.failed], [0, 2], lines().join("\n"));
  assert.ok(await fsp.stat(keptFile()), "the file was removed with its rows unwritten");
  assert.match(lines().join("\n"), /\[archive\] 2 row\(s\) left from the last shutdown could not be written; archive-exit-rows\.jsonl is kept and tried again on the next start\./);
  const next = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([next.recovered, next.alreadyOnDisk], [2, 0]);
  assert.deepEqual(await values(K), ["1", "2"]);
});

/** Record through a disk that refuses every append, and keep what the way out could not write, as the last exit would. Returns the kept lines, parsed. */
async function keptThroughRefusingDisk(record: () => void): Promise<{ headers: string[]; row: unknown[] }[]> {
  const real = fsp.appendFile;
  (fsp as any).appendFile = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  try {
    record();
    await sampleArchive.settleForExit();
    assert.equal(sampleArchive.keepUnwritten().kept, true);
  } finally {
    (fsp as any).appendFile = real;
    syncBuiltinESMExports();
  }
  return (await fsp.readFile(keptFile(), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
}

/** Put a recorded row on disk as its write would have, had it landed after all: its cells as recorded, after the kept row's stamp. */
async function landedAfterAll(key: string, base: string, kept: { headers: string[]; row: unknown[] }, recorded: (string | number)[]) {
  const dir = serviceDirPath(key, DATE);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${base}.csv`), encodeRow(kept.headers) + encodeRow([kept.row[0] as string, ...recorded]));
}

// A row the last process kept and that landed after all is not written twice,
// whatever its cells or column names. The replay once compared a kept row by
// its header's order with a row on disk by its record's key order, which puts
// a column named like a number first; and kept a NaN reading as null, which
// the file holds as NaN.
for (const [what, key, metrics, recorded] of [
  // Columns sorted as recordSpl sorts them: 125, 63, LAeq.
  ["a column named like a number", "kept-int-columns", { LAeq: 90, "63": 70, "125": 71 }, ["i1", "Song", 71, 70, 90]],
  ["a reading that is not a number", "kept-nan", { LAeq: Number.NaN }, ["i1", "Song", Number.NaN]],
] as const) {
  test(`a kept row that landed after all is not written twice: ${what}`, async (t) => {
    const heard = recordConsole(t);
    const [kept] = await keptThroughRefusingDisk(() => sampleArchive.recordSpl(ctxOf(key), "i1", "Song", metrics));
    await landedAfterAll(key, "spl", kept!, [...recorded]);
    const r = await sampleArchive.recoverExitRows();
    await sampleArchive.flush();
    const onDisk = parseRows(await fsp.readFile(path.join(serviceDirPath(key, DATE), "spl.csv"), "utf8")).slice(1);
    assert.deepEqual([r.recovered, r.alreadyOnDisk, onDisk.length], [0, 1, 1], `${JSON.stringify(onDisk)}\n${heard.text("log", "warn", "error").join("\n")}`);
  });
}

// Two identical rows can both be real (two automation events in one
// millisecond). Copies are counted: one on disk matches one kept, and the
// other kept is written. A row on disk matched by its value alone would drop it.
test("recovering counts copies: of two identical kept rows, one already on disk, the other is written", async (t) => {
  const heard = recordConsole(t);
  const K = "kept-twins";
  await seed(K, [`${DATE}T15:00:01.000Z,1,1,1`]);
  await fsp.writeFile(keptFile(), keptLine(K, 1) + keptLine(K, 1));
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.alreadyOnDisk], [1, 1], heard.text("log", "warn", "error").join("\n"));
  assert.deepEqual(await values(K), ["1", "1"]);
});

// A row kept for a service whose folder is gone by the next start (a merge
// that finished as the process exited, or a deletion) once made the folder
// again, bare, with no line naming it. It is not written now, the file is
// kept aside, and a line names the folder. A folder never made (the service's
// first rows were the ones kept) is still made: the kept-torn case above.
test("a kept row for a folder that is gone is not written, and is kept aside with a line naming the folder", async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const K = "kept-folder-gone";
  await seed(K, []);
  const [kept] = await keptThroughRefusingDisk(() => att(K, 1));
  assert.equal((kept as { folderExisted?: unknown }).folderExisted, true, JSON.stringify(kept));
  await fsp.rm(serviceDirPath(K, DATE), { recursive: true });
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.folderGone, r.failed], [0, 1, 0], lines().join("\n"));
  assert.equal(await fsp.stat(serviceDirPath(K, DATE)).catch(() => null), null, "the folder was made again");
  assert.match(lines().join("\n"), /\[archive\] 2026-09-13_kept-folder-gone: 1 row\(s\) left from the last shutdown were not written: the folder was there when they were kept and is gone now \(merged away or deleted since\)\./);
  assert.match(lines().join("\n"), /\[archive\] archive-exit-rows\.jsonl: 1 row\(s\) for a folder that is gone were not written; they are kept in archive-exit-rows\.no-folder-\d+\.jsonl\./);
  assert.equal(await fsp.stat(keptFile()).catch(() => null), null);
  const aside = path.join(process.env.STAGE_UTILITY_DATA!, r.keptAs!);
  assert.match(await fsp.readFile(aside, "utf8"), /kept-folder-gone/, "the file kept aside is not the one read");
  await fsp.rm(aside);
});

// A disk slow enough to stick the removal of a merged-away folder does not take the rows
// held behind it either, so they are kept, and the removal lands as the process exits.
// Kept for that folder, the next start would set them aside as rows of a folder that is
// gone: they are the target's from the moment the removal begins (beginRemove).
test("rows held while a merged-away folder is being removed, and refused by the disk on the way out, are written to the target on the next start", async (t) => {
  const heard = recordConsole(t);
  const savedExit = { ...exitLimits };
  exitLimits.holdWaitMs = 50;
  t.after(() => Object.assign(exitLimits, savedExit));
  const A = "kept-removing-src", T = "kept-removing-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const g = gate();
  const paused = pauseAt("rmdir", serviceDirPath(A, DATE), g);
  const realWrite = fsp.writeFile;
  let work: Promise<unknown> = Promise.resolve();
  const merging = sampleArchive
    .withHold([folderOf(A), folderOf(T)], () => (work = sampleArchive.mergeInto(ctxOf(A), ctxOf(T))))
    .then(() => "merged", (err: unknown) => err);
  try {
    await paused.arrived;
    (fsp as any).writeFile = async () => {
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    };
    await keptThroughRefusingDisk(() => {
      att(A, 61);
      att(T, 62);
    });
  } finally {
    (fsp as any).writeFile = realWrite;
    syncBuiltinESMExports();
    g.open();
    paused.undo();
  }
  await merging;
  await work.catch(() => undefined);
  assert.equal(await fsp.stat(serviceDirPath(A, DATE)).catch(() => null), null, "setup: the removal never landed");
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.folderGone, r.failed, r.keptAs], [2, 0, 0, null], heard.text("log", "warn", "error").join("\n"));
  assert.deepEqual((await values(T)).sort(), ["1", "2", "61", "62"]);
});

// A file with rows for a folder that is there and one that is gone: the first
// are written, and only the second set aside, so nothing in the aside file is
// on disk already.
test("a kept file for a folder that is there and one that is gone sets aside only the rows not written", async (t) => {
  const heard = recordConsole(t);
  const OK = "kept-mixed-ok";
  const GONE = "kept-mixed-gone";
  await seed(OK, []);
  const line = (key: string, n: number) => keptLine(key, n).replace(/\}\n$/, ',"folderExisted":true}\n');
  await fsp.writeFile(keptFile(), line(OK, 1) + line(GONE, 2) + line(OK, 3));
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.folderGone, r.failed, r.unreadable], [2, 1, 0, 0], heard.text("log", "warn", "error").join("\n"));
  assert.deepEqual(await values(OK), ["1", "3"]);
  const aside = path.join(process.env.STAGE_UTILITY_DATA!, r.keptAs!);
  assert.equal(await fsp.readFile(aside, "utf8"), line(GONE, 2));
  assert.equal(await fsp.stat(keptFile()).catch(() => null), null);
  await fsp.rm(aside);
});

// A cell with a comma, a quote and a line break goes through the spill and the
// replay as the file would hold it, written once, and found on disk the second time.
test("a cell with a comma, a quote and a line break is written once from a kept file", async (t) => {
  const heard = recordConsole(t);
  const K = "kept-quoted";
  await fsp.mkdir(serviceDirPath(K, DATE), { recursive: true });
  const detail = 'Lights, "warm"\nthen up';
  await keptThroughRefusingDisk(() => sampleArchive.recordEvent(ctxOf(K), "automation", "rule", detail));
  const spill = await fsp.readFile(keptFile(), "utf8");
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  await fsp.writeFile(keptFile(), spill); // a start cut short: the same file again
  const again = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  const rows = parseRows(await fsp.readFile(path.join(serviceDirPath(K, DATE), "events.csv"), "utf8")).slice(1);
  assert.deepEqual([r.recovered, again.recovered, again.alreadyOnDisk], [1, 0, 1], heard.text("log", "warn", "error").join("\n"));
  assert.deepEqual(rows.map((row) => row[3]), [detail]);
});

// A row that cannot be written now and one for a gone folder in one file, with
// nothing written: the file is not rewritten, and the next start tries the first
// again; the gone folder's row is said, and set aside once nothing else is left to try.
test("a kept file none of whose rows could be written, one of them for a gone folder, is left as it was", async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const FAIL = "kept-both-fail";
  const GONE = "kept-both-gone";
  await seed(FAIL, []);
  const line = (key: string, n: number) => keptLine(key, n).replace(/\}\n$/, ',"folderExisted":true}\n');
  const text = line(FAIL, 1) + line(GONE, 2);
  await fsp.writeFile(keptFile(), text);
  const real = fsp.appendFile;
  (fsp as any).appendFile = async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = await sampleArchive.recoverExitRows();
  } finally {
    (fsp as any).appendFile = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual([r.recovered, r.failed, r.folderGone, r.keptAs], [0, 1, 1, null], lines().join("\n"));
  assert.equal(await fsp.readFile(keptFile(), "utf8"), text, "the file was not kept whole for the next start");
  assert.match(lines().join("\n"), /2026-09-13_kept-both-gone: 1 row\(s\) left from the last shutdown were not written: the folder was there/);
  const next = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([next.recovered, next.folderGone], [1, 1]);
  assert.equal(await fsp.readFile(path.join(process.env.STAGE_UTILITY_DATA!, next.keptAs!), "utf8"), line(GONE, 2));
  await fsp.rm(path.join(process.env.STAGE_UTILITY_DATA!, next.keptAs!));
});

/** `fn` with fs[name] answered by `hook`, which makes the real call with `act`. */
async function whileFs<T>(name: "rename" | "open" | "rm" | "appendFile", hook: (args: unknown[], act: () => Promise<unknown>) => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const real = (fsp as any)[name];
  (fsp as any)[name] = (...args: unknown[]) => hook(args, () => real(...args));
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    (fsp as any)[name] = real;
    syncBuiltinESMExports();
  }
}
const eio = () => Object.assign(new Error("i/o error"), { code: "EIO" });
/** A service whose raw files cannot be read: a file is where its folder would be. */
async function seedUnreadable(key: string) {
  await fsp.mkdir(path.dirname(serviceDirPath(key, DATE)), { recursive: true });
  await fsp.writeFile(serviceDirPath(key, DATE), "");
}

// The rows a start wrote leave the file though others stay: kept, they would be written
// again by a start after a merge had moved them. What stays is what it was, to the byte,
// but for the newline a cut last line lacks, without which the next row kept runs on from it.
test("a start that writes some of the kept rows leaves the others in the file as they were, and every start after it does the same", async (t) => {
  const heard = recordConsole(t);
  const [OK, BAD, LATER] = ["part-ok", "part-bad", "part-later"];
  await seed(OK, [`${DATE}T15:00:03.000Z,3,3,3`]);
  await seedUnreadable(BAD);
  const torn = keptLine(BAD, 9).slice(0, 30);
  await fsp.writeFile(keptFile(), keptLine(OK, 1) + "{not a row \u00e9}\n" + keptLine(BAD, 5) + keptLine(OK, 3) + keptLine(OK, 2) + keptLine(BAD, 6) + torn);
  const rest = "{not a row \u00e9}\n" + keptLine(BAD, 5) + keptLine(BAD, 6) + torn + "\n";
  const first = await sampleArchive.recoverExitRows();
  assert.deepEqual([first.recovered, first.alreadyOnDisk, first.failed, first.unreadable, first.keptAs], [2, 1, 2, 2, null], heard.text().join("\n"));
  assert.equal(await fsp.readFile(keptFile(), "utf8"), rest);
  const second = await sampleArchive.recoverExitRows();
  assert.deepEqual([second.recovered, second.alreadyOnDisk, second.failed], [0, 0, 2]);
  assert.equal(await fsp.readFile(keptFile(), "utf8"), rest);
  assert.deepEqual(await values(OK), ["3", "1", "2"]);

  // The next stop keeps a row of its own in the file, after them.
  await seed(LATER, []);
  await whileFs("appendFile", () => Promise.reject(eio()), async () => {
    att(LATER, 7);
    await sampleArchive.settleForExit();
    assert.deepEqual(sampleArchive.keepUnwritten(), { rows: 1, kept: true });
  });
  await fsp.rm(serviceDirPath(BAD, DATE));
  const third = await sampleArchive.recoverExitRows();
  assert.deepEqual([third.recovered, third.failed, third.unreadable], [3, 0, 2], heard.text().join("\n"));
  assert.deepEqual([await values(BAD), await values(LATER), await values(OK)], [["5", "6"], ["7"], ["3", "1", "2"]]);
  assert.equal(await fsp.stat(keptFile()).catch(() => null), null);
  const aside = path.join(process.env.STAGE_UTILITY_DATA!, third.keptAs!);
  assert.equal(await fsp.readFile(aside, "utf8"), "{not a row \u00e9}\n" + torn + "\n");
  await fsp.rm(aside);
});

// The file is the only copy a power cut leaves of a row not yet synced, so the row's raw
// file, its folder and the folders above are synced before the row leaves it: by a rewrite,
// or with the file itself.
for (const partly of [true, false]) {
  test(`a kept row's raw file and folders are synced before the file is ${partly ? "rewritten without it" : "removed"}`, async (t) => {
    recordConsole(t);
    const K = `synced-${partly}`;
    if (partly) await seedUnreadable(`${K}-bad`);
    await fsp.writeFile(keptFile(), keptLine(K, 1) + (partly ? keptLine(`${K}-bad`, 2) : ""));
    const calls: string[] = [];
    const said = (p: unknown) => path.relative(process.env.STAGE_UTILITY_DATA!, String(p)).replace(folderOf(K), "K").replace(/\.\d+\.\d+\.tmp$/, ".tmp") || "data";
    const noted = (name: string) => (args: unknown[], act: () => Promise<unknown>) => (calls.push(`${name} ${said(args.at(name === "rename" ? 1 : 0))}`), act());
    await whileFs("rename", noted("rename"), () => whileFs("rm", noted("rm"), () => whileFs("appendFile", noted("append"), () => whileFs("open", async ([file], act) => {
      const fh = (await act()) as fsp.FileHandle;
      const sync = fh.sync.bind(fh);
      fh.sync = () => (calls.push(`sync ${said(file)}`), sync());
      return fh;
    }, () => sampleArchive.recoverExitRows()))));
    assert.deepEqual(calls, [
      "append archive/K/attendance.csv", "append archive/K/attendance.csv", // the header, then the row
      "sync archive/K/attendance.csv", "sync archive/K", "sync archive", "sync data",
      ...(partly ? ["sync .archive-exit-rows.jsonl.tmp", "rename archive-exit-rows.jsonl", "sync data"] : ["rm archive-exit-rows.jsonl"]),
    ]);
    assert.deepEqual(await values(K), ["1"]);
    await fsp.rm(keptFile(), { force: true });
  });
}

test("a raw file that cannot be synced keeps its rows in the file, and the next start writes none of them twice", async (t) => {
  const heard = recordConsole(t);
  const K = "unsynced";
  const text = keptLine(K, 1) + keptLine(K, 2);
  await fsp.writeFile(keptFile(), text);
  const r = await whileFs("open", async ([file], act) => {
    const fh = (await act()) as fsp.FileHandle;
    if (String(file).endsWith("attendance.csv")) fh.sync = () => Promise.reject(eio());
    return fh;
  }, () => sampleArchive.recoverExitRows());
  assert.deepEqual([r.recovered, r.failed], [0, 2]);
  assert.equal(await fsp.readFile(keptFile(), "utf8"), text);
  assert.equal(heard.matching("[archive] 2026-09-13_unsynced: its attendance files could not be synced to disk, so its rows stay in archive-exit-rows.jsonl").length, 1, heard.text().join("\n"));
  const next = await sampleArchive.recoverExitRows();
  assert.deepEqual([next.recovered, next.alreadyOnDisk, next.failed], [0, 2, 0]);
  assert.deepEqual(await values(K), ["1", "2"]);
  assert.equal(await fsp.stat(keptFile()).catch(() => null), null);
});

// A call never answered is what a kill leaves on disk: made, or not.
for (const [i, c] of ([
  { at: "open", how: "fail", whole: true },
  { at: "rename", how: "fail", whole: true },
  { at: "open", how: "hang", whole: true },
  { at: "rename", how: "hang", whole: true },
  { at: "rename", how: "acted", whole: false },
] as const).entries()) {
  test(`the rewrite's ${c.at} ${c.how === "fail" ? "failing" : `${c.how === "acted" ? "made" : "not made"} as the server is killed`}: no row is lost, and the next start writes none twice`, async (t) => {
    const heard = recordConsole(t);
    const [OK, BAD] = [`rewrite-ok-${i}`, `rewrite-bad-${i}`];
    await seedUnreadable(BAD);
    const text = keptLine(OK, 1) + keptLine(BAD, 2) + keptLine(OK, 3);
    await fsp.writeFile(keptFile(), text);
    let reached!: () => void;
    const at = new Promise<void>((resolve) => (reached = resolve));
    const r = await whileFs(c.at, async (args, act) => {
      if (!String(args[0]).includes("archive-exit-rows.jsonl.")) return act();
      if (c.how === "acted") await act();
      reached();
      if (c.how === "fail") throw eio();
      return new Promise(() => {});
    }, async () => {
      const start = sampleArchive.recoverExitRows();
      await at;
      return c.how === "fail" ? start : null;
    });
    if (c.how === "fail") {
      assert.deepEqual([r!.recovered, r!.failed], [2, 1], "the start did not go on");
      assert.equal(heard.matching("archive-exit-rows.jsonl could not be rewritten, set aside or removed").length, 1, heard.text().join("\n"));
    }
    assert.equal(await fsp.readFile(keptFile(), "utf8"), c.whole ? text : keptLine(BAD, 2));
    assert.deepEqual(await values(OK), ["1", "3"]);
    await fsp.rm(serviceDirPath(BAD, DATE));
    const next = await sampleArchive.recoverExitRows();
    assert.deepEqual([next.recovered, next.alreadyOnDisk, next.failed], [1, c.whole ? 2 : 0, 0]);
    assert.deepEqual([await values(OK), await values(BAD)], [["1", "3"], ["2"]]);
    assert.equal(await fsp.stat(keptFile()).catch(() => null), null);
  });
}

// One service's rows from two exits: kept once while its folder was there, and
// once before it was ever made. With the folder gone now, the first is set
// aside and the second makes the folder and is written.
test("one service's kept rows, some kept with its folder there and some before it was made", async (t) => {
  const heard = recordConsole(t);
  const K = "kept-mixed-flag";
  const was = (n: number) => keptLine(K, n).replace(/\}\n$/, ',"folderExisted":true}\n');
  await fsp.writeFile(keptFile(), was(1) + keptLine(K, 2));
  const r = await sampleArchive.recoverExitRows();
  await sampleArchive.flush();
  assert.deepEqual([r.recovered, r.folderGone], [1, 1], heard.text("log", "warn", "error").join("\n"));
  assert.deepEqual(await values(K), ["2"]);
  assert.equal(await fsp.readFile(path.join(process.env.STAGE_UTILITY_DATA!, r.keptAs!), "utf8"), was(1));
  await fsp.rm(path.join(process.env.STAGE_UTILITY_DATA!, r.keptAs!));
});

// The set-aside file is written before the spill is removed: when writing it
// fails, the spill is still there whole for the next start, and no row is lost.
test("a set-aside file that cannot be written leaves the kept file as it was", async (t) => {
  const heard = recordConsole(t);
  const lines = () => heard.text("log", "warn", "error");
  const K = "kept-aside-fails";
  const text = keptLine(K, 1) + keptLine(K, 2).slice(0, 20);
  await fsp.writeFile(keptFile(), text);
  const real = fsp.rename;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (String(to).includes(".unreadable-")) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    return (real as any)(from, to);
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = await sampleArchive.recoverExitRows();
  } finally {
    (fsp as any).rename = real;
    syncBuiltinESMExports();
  }
  await sampleArchive.flush();
  assert.equal(await fsp.readFile(keptFile(), "utf8").catch(() => "(gone)"), text, lines().join("\n"));
  assert.deepEqual([r.recovered, r.unreadable, r.keptAs], [1, 1, null]);
  assert.match(lines().join("\n"), /archive-exit-rows\.jsonl could not be rewritten, set aside or removed after its rows were written/);
  await fsp.rm(keptFile());
});

// One reader that throws does not keep the next from being told.
test("a reader that throws does not keep the next reader from being told of held rows", async (t) => {
  recordConsole(t);
  const K = "held-two-readers";
  await seed(K, []);
  const told: string[] = [];
  const first = sampleArchive.onHeldRowsWritten(() => {
    throw new Error("a reader that fails on purpose");
  });
  const second = sampleArchive.onHeldRowsWritten((ctx, base) => void told.push(`${ctx.serviceKey} ${base}`));
  t.after(() => {
    first();
    second();
  });
  const notTold: string[] = [];
  await sampleArchive.withHold([folderOf(K)], async () => att(K, 1), { notTold });
  await sampleArchive.flush();
  assert.deepEqual(told, [`${K} attendance`]);
  assert.deepEqual(notTold, [`${folderOf(K)} (attendance)`]);
  assert.deepEqual(await values(K), ["1"]);
});
