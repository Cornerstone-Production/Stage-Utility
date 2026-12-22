// The hold itself: what a folder held by a merge or an import does with the
// rows recorded meanwhile. Real recorder entry points and the real withHold and
// mergeInto; fs is wrapped only to keep a merge open, and holdLimits is set
// small so the cap and the 30 s line run without waiting.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("sample-archive-hold-");

const { sampleArchive, holdLimits } = await import("./sample-archive.js");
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

test("past the cap, rows are dropped and counted, never silently", async (t) => {
  const lines = captureConsole(t, "log", "error");
  const saved = { ...holdLimits };
  holdLimits.maxParkedRows = 3;
  t.after(() => Object.assign(holdLimits, saved));
  const K = "cap";
  await seed(K, []);
  await sampleArchive.withHold([folderOf(K)], async () => {
    for (let n = 1; n <= 5; n++) att(K, n);
  });
  await sampleArchive.flush(folderOf(K));
  assert.deepEqual(await values(K), ["1", "2", "3"], "the earliest rows up to the cap are the ones kept");
  const text = lines.join("\n");
  assert.equal(text.match(/dropping rows recorded for this service/g)?.length, 1, "the cap is said once");
  assert.match(text, /writing 3 row\(s\) recorded while a merge or import held it.*2 more were dropped at the limit/);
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
