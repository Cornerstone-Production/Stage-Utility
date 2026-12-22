// The hold itself: what a folder held by a merge or an import does with the
// rows recorded meanwhile. Real recorder entry points and the real withHold and
// mergeInto; fs is wrapped only to keep a merge open, and holdLimits is set
// small so the limit and the 30 s line run without waiting.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("sample-archive-hold-");

const { sampleArchive, holdLimits, exitLimits, HoldStoppedError, MERGE_STOPPED } = await import("./sample-archive.js");
const { serviceDirName, serviceDirPath } = await import("./archive-paths.js");
const { parseRows } = await import("../csv.js");

const DATE = "2026-09-13";
const HDR = "at,attendance,occupancy,rawAttendance";
const ctxOf = (serviceKey: string) => ({ serviceKey, serviceDate: DATE });
const folderOf = (key: string) => serviceDirName(key, DATE);
const att = (key: string, n: number) => sampleArchive.recordAttendance(ctxOf(key), { attendance: n, occupancy: n, rawAttendance: n });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pending = Symbol("pending");
const stillPending = async (p: Promise<unknown>) => (await Promise.race([p.then(() => "settled"), wait(30).then(() => pending)])) === pending;

/** The attendance values in one folder, in file order. */
async function values(key: string): Promise<string[]> {
  const dir = serviceDirPath(key, DATE);
  const out: string[] = [];
  for (const name of (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith("attendance")).sort()) {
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
  captureConsole(t, "log");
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
  assert.deepEqual(got.slice(-6), ["10", "11", "12", "13", "14", "15"], "parked rows missing or out of order");
  assert.equal(got.length, 8);
  assert.deepEqual(await values(A), [], "the merged-away source folder was recreated");
});

test("a merge that throws lets go of its folders, and the rows it held are written where they were recorded", async (t) => {
  captureConsole(t, "log");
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

/** Set the limits for one test. */
function limits(t: { after: (fn: () => void) => void }, set: Partial<typeof holdLimits>) {
  const saved = { ...holdLimits };
  Object.assign(holdLimits, set);
  t.after(() => Object.assign(holdLimits, saved));
}

test("a merge still reading when a folder fills is stopped at once, writes nothing, and the rows land where they were recorded", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  limits(t, { stopEditAt: 3 });
  const A = "stop-src", T = "stop-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const g = gate();
  const paused = pauseAtRead(path.join(serviceDirPath(A, DATE), "attendance.csv"), g);
  const merging = sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  try {
    await paused.arrived;
    for (const n of [31, 32, 33]) att(A, n);
    // Answered while the read is still stuck: the caller is not kept waiting on the disk.
    const timedOut = Symbol("timed out");
    const answer = await Promise.race([merging.then(() => "merged", (err: unknown) => err), wait(1_000).then(() => timedOut)]);
    assert.ok(answer instanceof HoldStoppedError, "a merge still reading when a folder filled was not stopped");
    assert.equal(answer.message, MERGE_STOPPED);
    await sampleArchive.flush();
    assert.deepEqual(await values(A), ["1", "31", "32", "33"], "the rows the merge held were lost or out of order");
    // The stuck read answers; what was stopped writes nothing.
    g.open();
    await wait(50);
  } finally {
    g.open();
    await merging.catch(() => undefined);
    paused.undo();
  }
  assert.deepEqual(await values(T), ["2"], "a stopped merge wrote into the target");
  assert.deepEqual(await values(A), ["1", "31", "32", "33"], "a stopped merge moved the source");
  assert.match(lines.join("\n"), /stop-src.*3 row\(s\) recorded while a merge or import held it are written now\. The merge was stopped/);
  // Nothing of it landed, so trying again works.
  limits(t, { stopEditAt: 20_000 });
  await sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  await sampleArchive.flush();
  assert.deepEqual(await values(T), ["2", "1", "31", "32", "33"]);
});

test("a merge stuck letting a writer finish is stopped too, and every row lands in order once the disk answers", async (t) => {
  captureConsole(t, "log", "warn", "error");
  limits(t, { stopEditAt: 2 });
  const A = "stuck-src", T = "stuck-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  // A writer open on the source whose append does not come back.
  const g = gate();
  const real = fsp.appendFile;
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let fired = false;
  (fsp as any).appendFile = async (p: unknown, ...rest: unknown[]) => {
    if (!fired && String(p).startsWith(serviceDirPath(A, DATE))) {
      fired = true;
      reached();
      await g.opened;
    }
    return (real as any)(p, ...rest);
  };
  syncBuiltinESMExports();
  try {
    att(A, 40);
    await arrived;
    const merging = sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
    att(A, 41);
    att(A, 42);
    const timedOut = Symbol("timed out");
    const first = await Promise.race([merging.then(() => "merged", (err: unknown) => err), wait(1_000).then(() => timedOut)]);
    assert.ok(first instanceof HoldStoppedError, "a merge stuck on a writer that does not finish was not stopped");
    g.open();
    await sampleArchive.flush();
  } finally {
    (fsp as any).appendFile = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual(await values(A), ["1", "40", "41", "42"]);
  assert.deepEqual(await values(T), ["2"]);
});

test("a merge replacing a file is not stopped and drops nothing; the wait is said, at most once per warnAfterMs", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error");
  limits(t, { stopEditAt: 3, warnAfterMs: 40 });
  const A = "slow-src", T = "slow-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const g = gate();
  const realRename = fsp.rename;
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to) === path.join(serviceDirPath(T, DATE), "attendance.csv")) {
      fired = true;
      reached();
      await g.opened;
    }
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  try {
    const merging = sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
    await arrived;
    for (let n = 50; n < 56; n++) att(T, n);
    att(A, 56);
    await wait(60);
    att(T, 57);
    assert.ok(await stillPending(merging), "a merge replacing a file was stopped");
    g.open();
    await merging;
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  await sampleArchive.flush();
  assert.deepEqual(await values(T), ["2", "1", "50", "51", "52", "53", "54", "55", "56", "57"], "a row was dropped or reordered");
  const said = lines.filter((l) => /slow-tgt: \d+ row\(s\) are waiting in memory .* None is dropped/.test(l));
  assert.deepEqual(said.map((l) => l.match(/(\d+) row/)![1]), ["3", "7"], "the wait was not said once, then once more after warnAfterMs");
});

test("a hold still open after warnAfterMs says how many rows are waiting", async (t) => {
  const lines = captureConsole(t, "warn", "log");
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
  const text = lines.join("\n");
  assert.match(text, /has been held by a merge or import for 0 s; 2 row\(s\) recorded since are waiting in memory/);
  assert.match(text, /writing 2 row\(s\) recorded while a merge or import held it, the oldest after \d+\.\d s\./);
  assert.deepEqual(await values(K), ["1", "2"]);
});

test("a hold with nothing recorded in it writes nothing and says nothing", async (t) => {
  const lines = captureConsole(t, "warn", "log");
  await sampleArchive.withHold([folderOf("quiet")], async () => {});
  assert.deepEqual(lines, []);
});

/** Hold `run` at the first call of fs[fn] on `target` until the gate opens. */
function pauseAt(fn: "readFile" | "mkdir" | "rename" | "rm", target: string, g: { opened: Promise<void> }) {
  const real = (fsp as any)[fn];
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let fired = false;
  (fsp as any)[fn] = async (...args: unknown[]) => {
    const at = String(fn === "rename" ? args[1] : args[0]);
    if (!(!fired && at === target)) return real(...args);
    fired = true;
    reached();
    await g.opened;
    try {
      return await real(...args);
    } finally {
      finish();
    }
  };
  syncBuiltinESMExports();
  return {
    arrived,
    /** The held call has run, once the gate opened: what a stopped merge does after has landed. */
    finished,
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
  ["replacing the target's file", "rename", "tgt"],
  ["removing the merged-away folder", "rm", "srcDir"],
] as const) {
  test(`on the way out, a merge ${where} leaves no row it held unwritten`, async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const savedExit = { ...exitLimits };
    exitLimits.waitMs = 50;
    t.after(() => Object.assign(exitLimits, savedExit));
    const A = `exit-${fn}-src`, T = `exit-${fn}-tgt`;
    await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
    await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
    const target =
      file === "src" ? path.join(serviceDirPath(A, DATE), "attendance.csv")
      : file === "tgt" ? path.join(serviceDirPath(T, DATE), "attendance.csv")
      : file === "tgtDir" ? serviceDirPath(T, DATE)
      : serviceDirPath(A, DATE);
    const g = gate();
    const paused = pauseAt(fn, target, g);
    // Held twice, as a History merge holds them (mergeServiceRecords, then mergeInto).
    const merging = sampleArchive
      .withHold([folderOf(A), folderOf(T)], () => sampleArchive.mergeInto(ctxOf(A), ctxOf(T)))
      .then(() => "merged", (err: unknown) => err);
    try {
      await paused.arrived;
      att(A, 61);
      att(T, 62);
      assert.equal(await sampleArchive.settleForExit(), null, lines.join("\n"));
      // Before the stuck call returns, as on a real exit: every row is on disk.
      const onDisk = [...(await values(A)), ...(await values(T))];
      assert.ok(onDisk.includes("61") && onDisk.includes("62"), `a held row was not written on the way out: ${onDisk.join(",")}`);
      g.open();
      await paused.finished;
      await merging;
      await wait(20); // and the step after it, which throws for a stopped merge
    } finally {
      g.open();
      paused.undo();
    }
    await sampleArchive.flush();
    // Whatever the stuck call did after, each row is still there once, in a file a reader reads.
    const all = [...(await values(A)), ...(await values(T))];
    assert.equal(all.filter((v) => v === "61").length, 1, `row 61: ${all.join(",")}`);
    assert.equal(all.filter((v) => v === "62").length, 1, `row 62: ${all.join(",")}`);
    if (fn === "rename") assert.ok((await attendanceFiles(T)).includes("attendance.2.csv"), "the rows of a file being replaced were not written beside it");
  });
}
