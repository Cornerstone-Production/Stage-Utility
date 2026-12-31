// A merge or an import holds the service folders it rewrites, and what those
// services record waits in memory until it lets go. Work that has not begun
// writing by its deadline (holdLimits) is taken as stuck on a disk that is not
// answering: it stops with nothing of it written, and the rows are written.
// Once it is moving a file it cannot stop, and nothing is dropped.
//
// Run on a mocked clock (Date and setTimeout, with performance.now moved along by the
// same ticks), so a deadline passes when the
// test ticks it, never in real time. fs is real and wrapped only to hold the
// work at a chosen call; a promise that must settle is polled with setImmediate.
// That wait is on real fs work the mocked clock does not drive, so it cannot
// move onto the clock: its bound (within) is a hang detector only, 30 s so a
// loaded machine cannot turn it red. stillPending's 40 ms can only err toward passing.

import { strict as assert } from "node:assert";
import { test, mock, type TestContext } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { recordConsole } from "../fixtures/console-record.js";
import type { SplItemHistory } from "../../types/stage.js";
import { attendanceRecord, splItem, splRecord } from "../fixtures/history-records.js";

tempDataDir("archive-hold-deadline-", { home: true });

const { sampleArchive, holdLimits, HoldStoppedError, MERGE_STOPPED } = await import("./sample-archive.js");
const { archiveRoot, serviceDirName, serviceDirPath } = await import("./archive-paths.js");
const { readArchiveRows, rolledFiles } = await import("./archive-rows.js");
const { parseRows } = await import("../csv.js");
const { partWayServices } = await import("./merge-marks.js");
const { attendanceStore } = await import("../attendance-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { HISTORY_BUSY, mergeServiceRecords } = await import("../history-edit.js");
const { mergingKeys } = await import("../service-recorder.js");
const { handlerErrorStatus } = await import("../remote-server.js");
const { replyMessage } = await import("../reply-error.js");
const { buildArchive, importArchive, IMPORT_STOPPED } = await import("./archive-bundle.js");

const DATE = "2026-09-20";
const HDR = "at,attendance,occupancy,rawAttendance";
const ctxOf = (serviceKey: string) => ({ serviceKey, serviceDate: DATE });
const folderOf = (key: string) => serviceDirName(key, DATE);
const att = (key: string, n: number) => sampleArchive.recordAttendance(ctxOf(key), { attendance: n, occupancy: n, rawAttendance: n });

const late = Symbol("late");
const realNow = performance.now.bind(performance);
/** What `p` settles with, polled for up to `ms` of real time; `late` if it has not. */
async function within<T>(p: Promise<T>, ms = 30_000): Promise<T | unknown> {
  let done = false;
  let out: unknown;
  p.then(
    (v) => ((done = true), (out = v)),
    (e: unknown) => ((done = true), (out = e)),
  );
  const end = realNow() + ms;
  while (!done && realNow() < end) await new Promise((r) => setImmediate(r));
  return done ? out : late;
}
const stillPending = async (p: Promise<unknown>) => (await within(p, 40)) === late;

function clock(t: TestContext) {
  const start = Date.parse(`${DATE}T15:00:00.000Z`);
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  t.mock.method(performance, "now", () => Date.now() - start);
  t.after(() => mock.timers.reset());
}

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
  return dir;
}

/** Hold the first call of fs[fn] on `target` (for rename, its destination) until `open`. */
function pauseAt(t: TestContext, fn: "readFile" | "rename" | "appendFile", target: string) {
  const real = (fsp as any)[fn];
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let fired = false;
  (fsp as any)[fn] = async (...args: unknown[]) => {
    const at = String(fn === "rename" ? args[1] : args[0]);
    if (!fired && (at === target || (fn === "appendFile" && at.startsWith(target)))) {
      fired = true;
      reached();
      await opened;
    }
    return real(...args);
  };
  syncBuiltinESMExports();
  const undo = () => {
    open();
    (fsp as any)[fn] = real;
    syncBuiltinESMExports();
  };
  t.after(undo);
  return { arrived, open, undo };
}

function attendanceFor(key: string, startMin: number) {
  const at = (m: number) => new Date(Date.parse(`${DATE}T14:00:00.000Z`) + m * 60_000).toISOString();
  return attendanceRecord({
    serviceKey: key, serviceDate: DATE, serviceTimeId: key, serviceTimeStartsAt: at(0), startedAt: at(startMin), serviceStartedAt: at(startMin),
    endedAt: at(startMin + 2), samples: [0, 1].map((i) => ({ t: at(startMin + i), attendance: 10 * i, occupancy: 10 * i })),
    attendanceBaseline: 0, totalAttendance: 10, peakAttendance: 10, peakOccupancy: 10, minOccupancy: 0, lastAttendance: 10, lastOccupancy: 10,
  });
}

/** Two recorded services, each with a record and a raw attendance file. */
async function pair(prefix: string) {
  const A = `${prefix}-src`, T = `${prefix}-tgt`;
  await attendanceStore.upsert(attendanceFor(T, 0));
  await attendanceStore.upsert(attendanceFor(A, 10));
  const aDir = await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  const tDir = await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  return { A, T, aDir, tDir };
}

test("a merge still reading at its deadline is stopped at once, writes nothing, and the rows land where they were recorded", async (t) => {
  const heard = recordConsole(t);
  clock(t);
  const A = "read-src", T = "read-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const paused = pauseAt(t, "readFile", path.join(serviceDirPath(A, DATE), "attendance.csv"));
  const merging = sampleArchive.withHold([folderOf(A), folderOf(T)], () => sampleArchive.mergeInto(ctxOf(A), ctxOf(T)), {
    startBy: Date.now() + 8_000,
  });
  await paused.arrived;
  att(A, 31);
  mock.timers.tick(7_999);
  assert.ok(await stillPending(merging), "stopped before its deadline");
  mock.timers.tick(1);
  // Answered while the read is still stuck: the caller is not kept waiting on the disk.
  const answer = await within(merging);
  assert.ok(answer instanceof HoldStoppedError, `a merge still reading at its deadline was not stopped: ${String(answer)}`);
  assert.equal(answer.message, MERGE_STOPPED);
  await sampleArchive.flush();
  assert.deepEqual(await values(A), ["1", "31"], "the row the merge held was lost");
  // The stuck read answers; what was stopped writes nothing.
  paused.undo();
  await within(new Promise((r) => setImmediate(r)));
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(await values(T), ["2"], "a stopped merge wrote into the target");
  assert.deepEqual(await values(A), ["1", "31"], "a stopped merge moved the source");
  assert.match(heard.text("log", "warn", "error").join("\n"), /read-src.*1 row\(s\) recorded while a merge or import held it are written now\. The merge was stopped/);
  // Nothing of it landed, so trying again works.
  await sampleArchive.mergeInto(ctxOf(A), ctxOf(T));
  await sampleArchive.flush();
  assert.deepEqual(await values(T), ["2", "1", "31"]);
});

test("a merge stuck letting a writer finish is stopped at its deadline with nothing held back, and every row lands once the disk answers", async (t) => {
  recordConsole(t);
  clock(t);
  const A = "stuck-src", T = "stuck-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  // A writer open on the source whose append does not come back.
  const paused = pauseAt(t, "appendFile", serviceDirPath(A, DATE));
  att(A, 40);
  await paused.arrived;
  const merging = sampleArchive.withHold([folderOf(A), folderOf(T)], () => sampleArchive.mergeInto(ctxOf(A), ctxOf(T)), {
    startBy: Date.now() + 8_000,
  });
  // Nothing is recorded while it waits: the deadline alone stops it.
  mock.timers.tick(8_000);
  const first = await within(merging);
  assert.ok(first instanceof HoldStoppedError, `a merge stuck on a writer that does not finish was not stopped: ${String(first)}`);
  att(A, 41);
  paused.undo();
  await sampleArchive.flush();
  assert.deepEqual(await values(A), ["1", "40", "41"]);
  assert.deepEqual(await values(T), ["2"]);
});

test("a merge moving a file at its deadline is not stopped and drops nothing; the wait is said every warnAfterMs", async (t) => {
  const heard = recordConsole(t);
  clock(t);
  const A = "slow-src", T = "slow-tgt";
  await seed(A, [`${DATE}T14:10:00.000Z,1,1,1`]);
  await seed(T, [`${DATE}T14:00:00.000Z,2,2,2`]);
  const paused = pauseAt(t, "rename", path.join(serviceDirPath(T, DATE), "attendance.101.csv"));
  const merging = sampleArchive.withHold([folderOf(A), folderOf(T)], () => sampleArchive.mergeInto(ctxOf(A), ctxOf(T)), {
    startBy: Date.now() + 8_000,
  });
  await paused.arrived;
  for (let n = 50; n < 53; n++) att(T, n);
  mock.timers.tick(8_000);
  assert.ok(await stillPending(merging), "a merge moving a file was stopped at its deadline");
  mock.timers.tick(holdLimits.warnAfterMs - 8_000);
  att(A, 53);
  mock.timers.tick(holdLimits.warnAfterMs);
  assert.ok(await stillPending(merging), "a merge moving a file was stopped");
  paused.open();
  assert.equal(late === (await within(merging)), false, "the merge never finished");
  await sampleArchive.flush();
  assert.deepEqual(await values(T), ["2", "50", "51", "52", "53", "1"], "a row was dropped or reordered");
  const said = heard.text("log", "warn", "error").filter((l) => /slow-tgt has been held by a merge or import for \d+ s; \d+ row\(s\) .* None is dropped/.test(l));
  assert.deepEqual(said.map((l) => l.match(/for (\d+) s; (\d+) row/)!.slice(1).join("/")), ["30/3", "60/3"], "the wait was not said once per warnAfterMs");
});

// The mark is the merge's first write. Stopped while it was being saved, the merge would
// have answered that nothing was written, and another could have begun before it came off.
test("a merge saving its mark at its deadline is not stopped", async (t) => {
  recordConsole(t);
  clock(t);
  const { A, T, tDir } = await pair("mark");
  await partWayServices(); // settles what the tests above left by calling mergeInto alone, so the save paused is this merge's
  const paused = pauseAt(t, "rename", path.join(process.env.STAGE_UTILITY_DATA!, "history-merges.json"));
  const merging = mergeServiceRecords(A, T);
  await paused.arrived;
  mock.timers.tick(holdLimits.mergeStartMs);
  assert.ok(await stillPending(merging), "a merge saving its mark was stopped at its deadline");
  paused.open();
  const outcome = await within(merging);
  assert.deepEqual((outcome as { merged?: string[] }).merged, ["attendance"], String(outcome));
  assert.equal(((await readArchiveRows(tDir, "attendance")) ?? []).length, 2);
});

test("a merge whose first write does not begin within mergeStartMs answers 503 and changed nothing", async (t) => {
  recordConsole(t);
  clock(t);
  const { A, T, aDir, tDir } = await pair("route");
  const paused = pauseAt(t, "readFile", path.join(aDir, "attendance.csv"));
  const merging = mergeServiceRecords(A, T);
  await paused.arrived;
  mock.timers.tick(holdLimits.mergeStartMs);
  const err = await within(merging);
  // What the dispatcher answers a thrown error with (remote-server.ts), and what the History panel shows.
  assert.equal(handlerErrorStatus(err), 503, `not stopped: ${String(err)}`);
  assert.equal(replyMessage(err), MERGE_STOPPED);
  assert.deepEqual(mergingKeys(), [], "a stopped merge left its keys marked");
  paused.undo();
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  await sampleArchive.flush();
  assert.deepEqual(((await readArchiveRows(aDir, "attendance")) ?? []).length, 1, "a stopped merge moved the source");
  assert.deepEqual(((await readArchiveRows(tDir, "attendance")) ?? []).length, 1, "a stopped merge wrote into the target");
  assert.ok(await attendanceStore.get(A), "a stopped merge removed the source's record");
  // Nothing landed, so the same merge goes through.
  const again = await within(mergeServiceRecords(A, T));
  assert.ok(again && typeof again === "object" && "merged" in again, `the retry failed: ${String(again)}`);
  assert.equal(((await readArchiveRows(tDir, "attendance")) ?? []).length, 2);
});

test("a merge whose first write begins a moment before its deadline completes", async (t) => {
  recordConsole(t);
  clock(t);
  const { A, T, tDir } = await pair("intime");
  const paused = pauseAt(t, "readFile", path.join(serviceDirPath(A, DATE), "attendance.csv"));
  const merging = mergeServiceRecords(A, T);
  await paused.arrived;
  mock.timers.tick(holdLimits.mergeStartMs - 1);
  paused.open();
  const outcome = await within(merging);
  assert.ok(outcome && typeof outcome === "object" && "merged" in outcome, `stopped though it began in time: ${String(outcome)}`);
  assert.deepEqual((outcome as { merged: string[] }).merged, ["attendance"]);
  mock.timers.tick(holdLimits.mergeStartMs);
  await sampleArchive.flush();
  assert.equal(((await readArchiveRows(tDir, "attendance")) ?? []).length, 2);
  assert.equal(await attendanceStore.get(A), null);
});

/**
 * A merge `queued` ms behind another that is moving a file (which no deadline
 * stops), then let through. With `front`, the merge behind is held at its first
 * read once it reaches the front of the queue.
 */
async function behindAnother(t: TestContext, prefix: string, queued: number, front = false) {
  const first = await pair(`${prefix}-ahead`);
  const second = await pair(`${prefix}-behind`);
  const holds: string[][] = [];
  const realHold = sampleArchive.withHold.bind(sampleArchive);
  t.mock.method(sampleArchive, "withHold", (folders: string[], ...rest: unknown[]) => (holds.push(folders), (realHold as any)(folders, ...rest)));
  const paused = pauseAt(t, "rename", path.join(first.tDir, "attendance.101.csv"));
  const ahead = mergeServiceRecords(first.A, first.T);
  await paused.arrived;
  const atFront = front ? pauseAt(t, "readFile", path.join(second.aDir, "attendance.csv")) : null;
  const behind = mergeServiceRecords(second.A, second.T);
  mock.timers.tick(queued);
  // Past the limit it is answered while the one ahead is still going, not when its turn comes.
  assert.equal(await stillPending(behind), queued <= holdLimits.queueWaitMs, "the second merge did not wait behind the first, or was not answered at the limit");
  paused.open();
  assert.ok(!((await within(ahead)) instanceof Error), "the merge ahead failed");
  return { second, behind, atFront, holdsOf: (dir: string) => holds.filter((f) => f.includes(path.basename(dir))) };
}

test("a merge that waited past queueWaitMs behind another edit is refused as busy, before it touches anything", async (t) => {
  recordConsole(t);
  clock(t);
  const { second, behind, holdsOf } = await behindAnother(t, "busy", holdLimits.queueWaitMs + 100);
  const err = await within(behind);
  assert.ok(err instanceof Error, `a merge that waited past queueWaitMs was started: ${String(err)}`);
  assert.equal(handlerErrorStatus(err), 409);
  assert.equal(replyMessage(err), HISTORY_BUSY);
  assert.deepEqual(holdsOf(second.tDir), [], "a merge refused as busy held its folders");
  assert.deepEqual(mergingKeys(), [], "a merge refused as busy left its keys marked");
  assert.ok(await attendanceStore.get(second.A), "a merge refused as busy removed its source's record");
  assert.equal(((await readArchiveRows(second.tDir, "attendance")) ?? []).length, 1, "a merge refused as busy wrote into its target");
});

test("a merge that waited just under queueWaitMs has its whole mergeStartMs from the front of the queue", async (t) => {
  recordConsole(t);
  clock(t);
  const { second, behind, atFront } = await behindAnother(t, "front", holdLimits.queueWaitMs - 100, true);
  await atFront!.arrived;
  mock.timers.tick(holdLimits.mergeStartMs - 100);
  atFront!.open();
  const outcome = await within(behind);
  assert.ok(outcome && typeof outcome === "object" && "merged" in outcome, `stopped though it began writing in time from the front: ${String(outcome)}`);
  await sampleArchive.flush();
  assert.equal(((await readArchiveRows(second.tDir, "attendance")) ?? []).length, 2);
});

test("a merge that reached the front in time but has not begun writing mergeStartMs later is stopped as too slow", async (t) => {
  recordConsole(t);
  clock(t);
  const { second, behind, atFront } = await behindAnother(t, "slow", holdLimits.queueWaitMs - 100, true);
  await atFront!.arrived;
  mock.timers.tick(holdLimits.mergeStartMs);
  const err = await within(behind);
  assert.ok(err instanceof HoldStoppedError, `a merge stuck past mergeStartMs from the front was not stopped: ${String(err)}`);
  assert.equal(handlerErrorStatus(err), 503);
  assert.equal(err.message, MERGE_STOPPED);
  assert.deepEqual(mergingKeys(), []);
  atFront!.undo();
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.ok(await attendanceStore.get(second.A), "the stopped merge removed its source's record");
});

test("a merge past its deadline while writing the records is not stopped", async (t) => {
  recordConsole(t);
  clock(t);
  const { A, T, tDir } = await pair("legs");
  const realUpsert = attendanceStore.upsert.bind(attendanceStore);
  let fired = false;
  t.mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
    if (!fired && r.serviceKey === T) {
      fired = true;
      mock.timers.tick(holdLimits.mergeStartMs * 2);
      att(T, 93);
    }
    return realUpsert(r as never);
  });
  const outcome = await within(mergeServiceRecords(A, T));
  assert.ok(fired, "the hook never fired");
  assert.deepEqual((outcome as { merged?: string[] }).merged, ["attendance"], `stopped while it wrote the records: ${String(outcome)}`);
  await sampleArchive.flush();
  assert.equal(((await readArchiveRows(tDir, "attendance")) ?? []).length, 3);
});

// An import stopped by its deadline leaves the records of every service it had
// raw files left to write for unwritten, so run again in the same mode each
// such service still differs and is redone whole: its files written before
// the stop are written again (the same bytes, or merged to the same rows) and
// the rest come in. A service the stop left with nothing to write keeps its
// records.

/** An SPL record of `key`, with `items` (the archive's copy has one). It has no meter, as one made before sound levels were read. */
const splFor = (key: string, items: SplItemHistory[] = []) =>
  splRecord({
    serviceKey: key, serviceDate: DATE, serviceTimeId: key, serviceTimeStartsAt: null, meterId: null, metricKey: null,
    startedAt: `${DATE}T09:00:00.000Z`, endedAt: `${DATE}T10:00:00.000Z`, items,
  });
/** An item of an older record: no leq and no type. */
const ITEM = splItem({ metrics: {}, maxSpl: 70, leqSpl: undefined, itemType: undefined, sampleCount: 1, startedAt: `${DATE}T09:10:00.000Z`, endedAt: `${DATE}T09:20:00.000Z` });

/** Each key recorded (a record and two raw files) and archived; then this box loses the raw files. */
async function archived(keys: string[]) {
  for (const k of keys) {
    await splHistoryStore.upsert(splFor(k, [ITEM]));
    sampleArchive.recordSpl(ctxOf(k), "i1", "Song", { dbA: 70 });
    sampleArchive.recordAttendance(ctxOf(k), { attendance: 7, occupancy: 7, rawAttendance: 7 });
  }
  await sampleArchive.flush();
  const zip = await buildArchive();
  for (const k of keys) await fsp.rm(serviceDirPath(k, DATE), { recursive: true, force: true });
  return zip;
}

type Imported = Awaited<ReturnType<typeof importArchive>>;

/**
 * Import `zip`. Every rename into a raw folder is listed; with `stopIn`, the
 * first file written into the `stopIn`th folder takes the service's whole deadline.
 */
async function imported(t: TestContext, zip: Uint8Array, mode: "merge" | "replace" | undefined, stopIn = 0) {
  const realRename = fsp.rename;
  const renamed: string[] = [];
  const folders: string[] = [];
  let first: string | null = null;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    const rel = path.relative(archiveRoot(), String(to));
    if (!rel.startsWith("..") && rel.includes(path.sep)) {
      renamed.push(rel);
      const folder = rel.split(path.sep)[0]!;
      if (!folders.includes(folder)) folders.push(folder);
      if (first === null && folders.length === stopIn) {
        first = rel;
        mock.timers.tick(holdLimits.importServiceMs);
      }
    }
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  const restore = () => {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  };
  t.after(restore);
  try {
    const result = (await within(importArchive(zip, mode ? { mode } : {}))) as Imported;
    assert.ok(Array.isArray(result?.rawFilesFailed), `the import failed: ${String(result)}`);
    return { result, renamed, first: first as string | null };
  } finally {
    restore();
  }
}

/** Every raw file of these keys, by path under the archive root, with its bytes. */
async function rawFiles(keys: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const dir = serviceDirPath(k, DATE);
    for (const name of (await fsp.readdir(dir).catch(() => [] as string[])).sort()) {
      out[path.join(folderOf(k), name)] = await fsp.readFile(path.join(dir, name), "utf8");
    }
  }
  return out;
}

const FILES_PER_SERVICE = ["attendance.csv", "spl.csv"];

for (const c of [
  // This box has the service with less in it: the merge makes its record the archive's.
  { name: "merge", mode: "merge" as const, before: (k: string) => splHistoryStore.upsert(splFor(k)) },
  { name: "replace", mode: "replace" as const, before: (k: string) => splHistoryStore.upsert(splFor(k, [{ ...ITEM, maxSpl: 60 }])) },
  { name: "new-service", mode: undefined, before: (k: string) => splHistoryStore.delete(k) },
]) {
  test(`an import (${c.name}) stopped at a service's deadline says what it left out; run again it brings exactly that in, and a third run changes nothing`, async (t) => {
    recordConsole(t);
    clock(t);
    const K = `st1:p-${c.name}:t1`;
    const zip = await archived([K]);
    await c.before(K);

    const stopped = await imported(t, zip, c.mode, 1);
    assert.ok(stopped.first, "the hook never fired");
    const left = stopped.result.rawFilesFailed.map((f) => f.file).sort();
    const all = FILES_PER_SERVICE.map((f) => path.join(folderOf(K), f));
    assert.deepEqual(left, all.filter((f) => f !== stopped.first), "the files left out were not said");
    for (const f of stopped.result.rawFilesFailed) {
      assert.equal(f.reason, IMPORT_STOPPED);
      assert.equal(f.stopped, true, "a file left out by the stop is not marked as one");
    }
    assert.deepEqual(Object.keys(await rawFiles([K])), [stopped.first], "the file written before the stop is not there");

    // A stopped import has ended: History edits go through.
    const { A, T } = await pair(`after-${c.name}`);
    const merged = await within(mergeServiceRecords(A, T));
    assert.ok(merged && typeof merged === "object" && "merged" in merged, `an edit after a stopped import failed: ${String(merged)}`);

    // The stopped service is in none of the lists of what was imported, and its record waits.
    assert.deepEqual(stopped.result.stoppedServices, [K]);
    for (const list of [stopped.result.added, stopped.result.merged, stopped.result.replaced, stopped.result.skipped]) {
      assert.ok(!list.includes(K), `the stopped service is listed as imported: ${JSON.stringify(stopped.result)}`);
    }

    // Run again: the record still differs, so the service is redone whole.
    const again = await imported(t, zip, c.mode);
    assert.deepEqual(again.result.skipped.filter((k) => k === K), [], "the retry found the stopped service's record already written");
    assert.deepEqual(again.result.stoppedServices, []);
    assert.deepEqual(again.result.rawFilesFailed, []);
    assert.deepEqual([...again.renamed].sort(), all, "the retry did not redo the service's files");
    await sampleArchive.flush();
    const dir = serviceDirPath(K, DATE);
    assert.deepEqual(((await readArchiveRows(dir, "spl")) ?? []).map((r) => r.dbA), ["70"]);
    assert.deepEqual(((await readArchiveRows(dir, "attendance")) ?? []).map((r) => r.attendance), ["7"]);

    // Once more: nothing is written and nothing changes.
    const before = await rawFiles([K]);
    const third = await imported(t, zip, c.mode);
    assert.deepEqual(third.renamed, [], "a third run wrote raw files");
    assert.deepEqual(third.result.rawFilesFailed, []);
    assert.deepEqual(await rawFiles([K]), before);
  });
}

test("an import stopped in the second of five new services says every later file; run again it brings in all of them once", async (t) => {
  recordConsole(t);
  clock(t);
  const keys = [1, 2, 3, 4, 5].map((n) => `st1:p-five:t${n}`);
  const zip = await archived(keys);
  for (const k of keys) await splHistoryStore.delete(k); // a restore to a fresh box

  const stopped = await imported(t, zip, undefined, 2);
  assert.ok(stopped.first, "the hook never fired");
  const written = Object.keys(await rawFiles(keys));
  assert.equal(written.length, FILES_PER_SERVICE.length + 1, `setup: the stop did not land in the second service: ${written.join(", ")}`);
  const all = keys.flatMap((k) => FILES_PER_SERVICE.map((f) => path.join(folderOf(k), f))).sort();
  assert.deepEqual(stopped.result.rawFilesFailed.map((f) => f.file).sort(), all.filter((f) => !written.includes(f)));

  // The first service is whole; the second, stopped part-way, and the three
  // not reached have no records yet.
  assert.deepEqual(stopped.result.added, [keys[0]]);
  assert.deepEqual(stopped.result.stoppedServices, keys.slice(1));
  for (const k of keys) assert.equal(!!(await splHistoryStore.get(k)), k === keys[0], `${k}: record`);

  const again = await imported(t, zip, undefined);
  assert.deepEqual(again.result.rawFilesFailed, []);
  assert.deepEqual(again.result.added, keys.slice(1));
  // The second service's file written before the stop is written again, with the same bytes.
  const redone = all.filter((f) => !f.startsWith(folderOf(keys[0]!) + path.sep));
  assert.deepEqual([...again.renamed].sort(), redone, "the retry did not redo exactly the services the stop left out");
  await sampleArchive.flush();
  for (const k of keys) {
    const dir = serviceDirPath(k, DATE);
    assert.deepEqual(((await readArchiveRows(dir, "spl")) ?? []).map((r) => r.dbA), ["70"], `${k}: spl`);
    assert.deepEqual(((await readArchiveRows(dir, "attendance")) ?? []).map((r) => r.attendance), ["7"], `${k}: attendance`);
  }
  const before = await rawFiles(keys);
  const third = await imported(t, zip, undefined);
  assert.deepEqual(third.renamed, []);
  assert.deepEqual(await rawFiles(keys), before);
});

// An open service is left out of an import whole (archive-import-open.test.ts),
// and that holds on a retry too: a service the stop left unwritten is written
// on the retry only once its recording has stopped.
test("on the retry after a stopped import, a service now recording is left out, its missing files included", async (t) => {
  recordConsole(t);
  clock(t);
  const keys = [1, 2, 3].map((n) => `st1:p-retry-open:t${n}`);
  const zip = await archived(keys);
  for (const k of keys) await splHistoryStore.delete(k);
  const stopped = await imported(t, zip, undefined, 1);
  assert.ok(stopped.first, "the hook never fired");
  const live = keys[1]!;
  assert.ok(stopped.result.rawFilesFailed.some((f) => f.file.startsWith(folderOf(live))), "setup: the stop left none of the live service's files out");

  // The second service is recording now: a recorder holds its record open.
  const { splRecorder } = await import("../spl-recorder.js");
  const rec = splRecorder as unknown as { current: unknown; currentKey: string | null };
  rec.current = { ...(splFor(live) as object), endedAt: null };
  rec.currentKey = live;
  t.after(() => {
    rec.current = null;
    rec.currentKey = null;
  });

  const again = await imported(t, zip, undefined);
  assert.deepEqual(again.result.leftOut.map((s) => `${s.serviceKey} ${s.reason}`), [`${live} recording`]);
  assert.ok(!again.renamed.some((f) => f.startsWith(folderOf(live) + path.sep)), `a file of the live service was written: ${again.renamed.join(", ")}`);
  assert.ok(!again.result.skipped.includes(live), "the left-out service is also listed as skipped");
  // The other services' missing files came in.
  const others = keys.filter((k) => k !== live).flatMap((k) => FILES_PER_SERVICE.map((f) => path.join(folderOf(k), f)));
  assert.deepEqual(Object.keys(await rawFiles(keys.filter((k) => k !== live))).sort(), others.sort());
});

// A service that already has its raw files here, imported over and stopped
// after its first file: the retry leaves no file holding the old copy, and
// writes nothing twice. Raw files go before records, so the question is
// whether the stopped service's record waits for them.

/** `key` recorded and archived; then this box's raw files are rewritten with other values. Returns the archive and its raw files. */
async function archivedThenChanged(key: string) {
  await splHistoryStore.upsert(splFor(key, [ITEM]));
  sampleArchive.recordSpl(ctxOf(key), "i1", "Song", { dbA: 70 });
  sampleArchive.recordAttendance(ctxOf(key), { attendance: 7, occupancy: 7, rawAttendance: 7 });
  await sampleArchive.flush();
  const zip = await buildArchive();
  const theirs = await rawFiles([key]);
  // Same files, other readings: this box's copy is not the archive's.
  for (const [rel, bytes] of Object.entries(theirs)) {
    await fsp.writeFile(path.join(archiveRoot(), rel), bytes.replace(",70\n", ",50\n").replace(",7,7,7\n", ",3,3,3\n"));
  }
  const mine = await rawFiles([key]);
  return { zip, theirs, mine };
}
/** The files of `key` by name only, so two keys' folders compare. */
const byName = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([p, b]) => [path.basename(p), b]));

for (const c of [
  { name: "replace", mode: "replace" as const, record: (k: string) => splHistoryStore.upsert(splFor(k, [{ ...ITEM, maxSpl: 60 }])) },
  // Merging this record with the archive's leaves it equal to the archive's.
  { name: "merge", mode: "merge" as const, record: (k: string) => splHistoryStore.upsert(splFor(k)) },
]) {
  test(`an import (${c.name}) over raw files already here, stopped after the first: the retry leaves no file as it was and writes nothing twice`, async (t) => {
    recordConsole(t);
    clock(t);
    // Control: the same import, not stopped.
    const C = `st1:p-existing-${c.name}-control:t1`;
    const control = await archivedThenChanged(C);
    assert.notDeepEqual(control.mine, control.theirs, "setup: the local files are the archive's");
    await c.record(C);
    const whole = await imported(t, control.zip, c.mode);
    assert.deepEqual(whole.result.rawFilesFailed, []);
    const want = byName(await rawFiles([C]));
    if (c.mode === "replace") assert.deepEqual(want, byName(control.theirs), "control: a replace did not leave the archive's files");
    for (const [name, bytes] of Object.entries(want)) {
      assert.notEqual(bytes, byName(control.mine)[name], `control: ${name} kept this box's copy`);
    }

    const K = `st1:p-existing-${c.name}:t1`;
    const { zip, mine } = await archivedThenChanged(K);
    await c.record(K);
    const stopped = await imported(t, zip, c.mode, 1);
    assert.ok(stopped.first, "the hook never fired");
    const afterStop = byName(await rawFiles([K]));
    const firstName = path.basename(stopped.first!);
    const otherNames = FILES_PER_SERVICE.filter((n) => n !== firstName);
    assert.equal(afterStop[firstName], want[firstName], "setup: the file before the stop was not written");
    for (const n of otherNames) assert.equal(afterStop[n], byName(mine)[n], `setup: ${n} was written though the import stopped before it`);
    assert.deepEqual(stopped.result.rawFilesFailed.map((f) => path.basename(f.file)), otherNames, "the stop did not say the files left out");

    const again = await imported(t, zip, c.mode);
    const seen = `skipped=${JSON.stringify(again.result.skipped)} replaced=${JSON.stringify(again.result.replaced)} merged=${JSON.stringify(again.result.merged)} renamed=${JSON.stringify(again.renamed)} rawFilesFailed=${JSON.stringify(again.result.rawFilesFailed)}`;
    assert.deepEqual(again.result.rawFilesFailed, [], seen);
    assert.deepEqual(byName(await rawFiles([K])), want, `the retry left a file other than the unstopped import's: ${seen}`);
    assert.deepEqual(c.mode === "replace" ? again.result.replaced : again.result.merged, [K], seen);
    const itemsOf = async (k: string) => ((await splHistoryStore.get(k)) as { items: unknown[] } | null)?.items;
    assert.deepEqual(await itemsOf(K), await itemsOf(C), "the retry's record is not the unstopped import's");

    // A third run changes nothing: no file written, no row doubled.
    const third = await imported(t, zip, c.mode);
    assert.deepEqual(third.renamed, [], "a third run wrote raw files");
    assert.deepEqual(third.result.skipped.filter((k) => k === K), [K]);
    assert.deepEqual(byName(await rawFiles([K])), want);
  });
}

test("a replace over five services already here, stopped in the second: the retry repairs the second to the fifth", async (t) => {
  recordConsole(t);
  clock(t);
  const keys = [1, 2, 3, 4, 5].map((n) => `st1:p-five-existing:t${n}`);
  for (const k of keys) {
    await splHistoryStore.upsert(splFor(k, [ITEM]));
    sampleArchive.recordSpl(ctxOf(k), "i1", "Song", { dbA: 70 });
    sampleArchive.recordAttendance(ctxOf(k), { attendance: 7, occupancy: 7, rawAttendance: 7 });
  }
  await sampleArchive.flush();
  const zip = await buildArchive();
  const theirs = await rawFiles(keys);
  // Same files, other readings, and another record: this box's copy is not the archive's.
  for (const [rel, bytes] of Object.entries(theirs)) {
    await fsp.writeFile(path.join(archiveRoot(), rel), bytes.replace(",70\n", ",50\n").replace(",7,7,7\n", ",3,3,3\n"));
  }
  for (const k of keys) await splHistoryStore.upsert(splFor(k, [{ ...ITEM, maxSpl: 60 }]));
  const mine = await rawFiles(keys);
  assert.notDeepEqual(mine, theirs, "setup: this box's files are the archive's");

  const stopped = await imported(t, zip, "replace", 2);
  assert.ok(stopped.first, "the hook never fired");
  assert.deepEqual(stopped.result.replaced, [keys[0]]);
  assert.deepEqual(stopped.result.stoppedServices, keys.slice(1));
  // Every file of the second to the fifth not written is said.
  const all = Object.keys(theirs).sort();
  assert.deepEqual(stopped.result.rawFilesFailed.map((f) => f.file).sort(), all.filter((f) => !f.startsWith(folderOf(keys[0]!)) && f !== stopped.first));
  for (const k of keys.slice(1)) assert.equal((await splHistoryStore.get(k) as { items: { maxSpl: number }[] }).items[0]!.maxSpl, 60, `${k}: its record was replaced though its files were not`);

  const again = await imported(t, zip, "replace");
  assert.deepEqual(again.result.rawFilesFailed, []);
  assert.deepEqual(again.result.replaced, keys.slice(1));
  assert.deepEqual(await rawFiles(keys), theirs, "the retry left a file as this box had it");
  for (const k of keys) assert.equal((await splHistoryStore.get(k) as { items: { maxSpl: number }[] }).items[0]!.maxSpl, 70, `${k}: record`);

  const third = await imported(t, zip, "replace");
  assert.deepEqual(third.renamed, []);
  assert.deepEqual(await rawFiles(keys), theirs);
});

// A raw file whose write FAILS is not a stop: the import goes on, the service's
// records land (History shows it, and the panel says its samples are missing),
// and it is listed as replaced. Pinned so the stop's rule cannot spread to it.
test("a replace whose raw write fails still writes the service's records and lists it as replaced", async (t) => {
  recordConsole(t);
  clock(t);
  const K = "st1:p-write-fails:t1";
  const { zip, mine } = await archivedThenChanged(K);
  await splHistoryStore.upsert(splFor(K, [{ ...ITEM, maxSpl: 60 }]));
  const realRename = fsp.rename;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (path.basename(String(to)) === "spl.csv" && String(to).includes(folderOf(K))) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  let result: Imported;
  try {
    result = (await within(importArchive(zip, { mode: "replace" }))) as Imported;
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(Array.isArray(result?.rawFilesFailed), `the import failed: ${String(result)}`);
  assert.deepEqual(result.rawFilesFailed.map((f) => [path.basename(f.file), f.stopped ?? false]), [["spl.csv", false]]);
  assert.deepEqual(result.replaced, [K]);
  assert.deepEqual(result.stoppedServices, []);
  assert.equal((await splHistoryStore.get(K) as { items: { maxSpl: number }[] }).items[0]!.maxSpl, 70, "the record was not written");
  assert.equal(byName(await rawFiles([K]))["spl.csv"], byName(mine)["spl.csv"], "setup: the failed file was written");
});
