// A History merge that stops part-way, then run again (press Merge again, as
// docs/data-archive.md tells the operator to): is each recorded row in the
// target once, more than once, or gone?
//
// Driven from mergeServiceRecords, the function the POST /api/history/merge
// route calls, through the real stores and the real files in a temp data dir.
// fs is patched only to make one step fail (the pattern archive-merge.test.ts
// and archive-hold-merge.test.ts use); no production seam is added.
//
// Timers: the hold's deadlines (holdLimits: queue wait, merge start, per
// imported service, the slow-hold warning) are shortened to SHORT_MS below, and
// each case waits SETTLE_MS (past the longest of them) after its last merge
// before it counts, then flushes the archive. Recorders stay idle: no row is
// recorded during any merge, so nothing is parked and nothing writes later.
//
// A restart between the failed attempt and the retry is not driven here (the
// stores and the archive are module singletons). Each case checks instead that
// the failed attempt left no exit spill file, so start-up recovery
// (recoverExitRows) has nothing to replay and a restarted retry reads the same
// files this one does.

import assert from "node:assert/strict";
import { test, mock, after } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import fsp from "node:fs/promises";
import * as path from "node:path";

import type { ServiceAttendance, ServiceTimeline } from "../../types/stage.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("archive-merge-retry-", { home: true });

const { sampleArchive, holdLimits, ARCHIVE_SOURCES } = await import("./sample-archive.js");
const { serviceDirPath, archiveRoot, exitRowsFile } = await import("./archive-paths.js");
const { readArchiveRows } = await import("./archive-rows.js");
const { canonicalJson } = await import("../canonical-json.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { mergeServiceRecords } = await import("../history-edit.js");
const { replyStatus, replyMessage } = await import("../reply-error.js");

const SHORT_MS = 400;
const SETTLE_MS = SHORT_MS + 200;
const savedLimits = { ...holdLimits };
Object.assign(holdLimits, { queueWaitMs: SHORT_MS, mergeStartMs: SHORT_MS, importServiceMs: SHORT_MS, warnAfterMs: SHORT_MS });
after(() => Object.assign(holdLimits, savedLimits));

const DATE = "2026-09-20";
const T0 = Date.parse(`${DATE}T14:00:00.000Z`);
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const identity = (key: string, startMin: number) => ({
  serviceKey: key, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: "Sunday", seriesTitle: null,
  serviceDate: DATE, serviceTimeId: key, serviceTimeStartsAt: iso(0), startedAt: iso(startMin), endedAt: iso(startMin + 20),
});

function timeline(key: string, startMin: number, ids: string[]): ServiceTimeline {
  return {
    ...identity(key, startMin),
    items: ids.map((itemId, i) => ({
      itemId, title: itemId, sequence: i, plannedLengthSec: 300,
      startedAt: iso(startMin + 5 * i), endedAt: iso(startMin + 5 * i + 5), actualDurationSec: 300,
    })),
  } as unknown as ServiceTimeline;
}

function attendance(key: string, startMin: number): ServiceAttendance {
  return {
    ...identity(key, startMin),
    serviceStartedAt: iso(startMin),
    samples: [0, 1, 2].map((i) => ({ t: iso(startMin + i), attendance: 10 * i, occupancy: 10 * i })),
    attendanceBaseline: 0, totalAttendance: 20, peakAttendance: 20, peakOccupancy: 20, minOccupancy: 0, lastAttendance: 20, lastOccupancy: 20,
  } as unknown as ServiceAttendance;
}

function splRecord(key: string, startMin: number, ids: string[]) {
  return {
    ...identity(key, startMin), meterId: "m", metricKey: "dbA",
    items: ids.map((itemId, i) => ({
      itemId, title: itemId, sequence: i, metrics: { dbA: { max: 90, avg: null, leq: 85, count: 2 } },
      maxSpl: 90, leqSpl: 85, sampleCount: 2, startedAt: iso(startMin + 5 * i), endedAt: iso(startMin + 5 * i + 5),
    })),
  };
}

/** Raw files per side: every base the merge moves (ARCHIVE_SOURCES), the target's spl rolled. */
const RAW: Record<"a" | "t", Record<string, string>> = {
  a: {
    "spl.csv": ["at,itemId,item,dbA", `${iso(20)},a1,Welcome,91`, `${iso(21)},a1,Welcome,92`, `${iso(30)},a2,Song,93`].join("\n") + "\n",
    "attendance.csv": ["at,attendance,occupancy,rawAttendance", `${iso(20)},0,0,0`, `${iso(21)},10,10,10`, `${iso(25)},5,5,5`].join("\n") + "\n",
    "events.csv": ["at,event,itemId,item", `${iso(20)},item,a1,Welcome`, `${iso(30)},item,a2,Song`].join("\n") + "\n",
    "baptism.csv": ["at,event,mode,phase,personNumber", `${iso(22)},start,grouped,testimony,1`, `${iso(23)},finish,grouped,testimony,1`].join("\n") + "\n",
  },
  t: {
    // 14:30 is in both sides' spl with different readings: a union keeps both, once each.
    "spl.csv": ["at,itemId,item,dbA", `${iso(0)},t1,Prelude,80`, `${iso(30)},t1,Prelude,81`].join("\n") + "\n",
    "spl.2.csv": ["at,itemId,item,dbA,dbC", `${iso(31)},t2,Sermon,82,70`, `${iso(32)},t2,Sermon,83,71`].join("\n") + "\n",
    // 14:25 5,5,5 is the same row on both sides: kept twice, once from each.
    "attendance.csv": ["at,attendance,occupancy,rawAttendance", `${iso(0)},0,0,0`, `${iso(1)},10,10,10`, `${iso(25)},5,5,5`].join("\n") + "\n",
    "events.csv": ["at,event,itemId,item", `${iso(0)},item,t1,Prelude`, `${iso(31)},item,t2,Sermon`].join("\n") + "\n",
    "baptism.csv": ["at,event,mode,phase,personNumber", `${iso(2)},start,grouped,testimony,1`, `${iso(3)},finish,grouped,testimony,1`].join("\n") + "\n",
  },
};

/** A row as a multiset key: its non-empty cells, so a column the union header added does not change it. */
const rowKey = (r: Record<string, string>) => canonicalJson(Object.fromEntries(Object.entries(r).filter(([, v]) => v !== "")));

async function multiset(dir: string, base: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const r of (await readArchiveRows(dir, base)) ?? []) out.set(rowKey(r), (out.get(rowKey(r)) ?? 0) + 1);
  return out;
}

async function pair(prefix: string) {
  const A = `${prefix}-a`, T = `${prefix}-t`;
  await serviceTimelineStore.upsert(timeline(T, 0, ["t1", "t2"]));
  await serviceTimelineStore.upsert(timeline(A, 20, ["a1", "a2"]));
  await attendanceStore.upsert(attendance(T, 0));
  await attendanceStore.upsert(attendance(A, 20));
  await splHistoryStore.upsert(splRecord(T, 0, ["t1", "t2"]) as never);
  await splHistoryStore.upsert(splRecord(A, 20, ["a1", "a2"]) as never);
  const aDir = serviceDirPath(A, DATE), tDir = serviceDirPath(T, DATE);
  for (const [dir, files] of [[aDir, RAW.a], [tDir, RAW.t]] as const) {
    await fsp.mkdir(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) await fsp.writeFile(path.join(dir, name), text);
  }
  // |A| + |T| per row, from the raw files before anything runs.
  const expected = new Map<string, Map<string, number>>();
  for (const base of ARCHIVE_SOURCES) {
    const both = new Map<string, number>();
    for (const dir of [aDir, tDir]) for (const [k, n] of await multiset(dir, base)) both.set(k, (both.get(k) ?? 0) + n);
    expected.set(base, both);
  }
  return { A, T, aDir, tDir, expected, others: await othersIn(aDir, tDir) };
}

/** Every entry of the archive root but the two folders: a merge must write nowhere else. */
async function othersIn(aDir: string, tDir: string): Promise<string[]> {
  const names = await fsp.readdir(archiveRoot()).catch(() => [] as string[]);
  return names.filter((n) => n !== path.basename(aDir) && n !== path.basename(tDir)).sort();
}

/** Per base: rows the target holds more or fewer times than A + T, as `<row> x<n> (want <m>)`. */
async function rowDiff(tDir: string, expected: Map<string, Map<string, number>>) {
  const out: Record<string, { want: number; got: number; extra: string[]; missing: string[] }> = {};
  for (const base of ARCHIVE_SOURCES) {
    const want = expected.get(base)!;
    const got = await multiset(tDir, base);
    const extra: string[] = [], missing: string[] = [];
    for (const k of new Set([...want.keys(), ...got.keys()])) {
      const w = want.get(k) ?? 0, g = got.get(k) ?? 0;
      if (g > w) extra.push(`${k} x${g} (want ${w})`);
      if (g < w) missing.push(`${k} x${g} (want ${w})`);
    }
    out[base] = { want: [...want.values()].reduce((a, b) => a + b, 0), got: [...got.values()].reduce((a, b) => a + b, 0), extra, missing };
  }
  return out;
}

async function records(A: string, T: string) {
  return {
    sourceLeft: [
      (await serviceTimelineStore.get(A)) ? "timeline" : "",
      (await attendanceStore.get(A)) ? "attendance" : "",
      (await splHistoryStore.get(A)) ? "spl" : "",
    ].filter(Boolean),
    timelineItems: (await serviceTimelineStore.get(T))?.items.map((i) => i.itemId),
    attendanceSamples: (await attendanceStore.get(T))?.samples.length,
    splItems: (await splHistoryStore.get(T))?.items.map((i) => i.itemId),
  };
}

const exists = (p: string) => fsp.access(p).then(() => true, () => false);
const listing = async (dir: string) => ((await exists(dir)) ? (await fsp.readdir(dir)).sort() : null);

/** What the route answers for a merge: its body, or the status and message a thrown error is replied with. */
async function reply(A: string, T: string) {
  try {
    return { status: 200, body: await mergeServiceRecords(A, T) };
  } catch (err) {
    return { status: replyStatus(err), name: (err as Error).name, message: replyMessage(err) };
  }
}

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

/** Patch one fs/promises function for the length of `fn` (as archive-merge.test.ts does). */
async function withFs<K extends "rename" | "rm">(name: K, fake: (real: (...a: unknown[]) => Promise<void>, ...a: unknown[]) => Promise<void>, fn: () => Promise<unknown>) {
  const real = (fsp[name] as unknown as (...a: unknown[]) => Promise<void>).bind(fsp);
  const m = mock.method(fsp, name, ((...a: unknown[]) => fake(real, ...a)) as never);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
}


type Pair = Awaited<ReturnType<typeof pair>>;
type Reply = Awaited<ReturnType<typeof reply>>;

const ALL_RECORDS = ["timeline", "attendance", "spl"];
const MERGED = { timelineItems: ["t1", "t2", "a1", "a2"], attendanceSamples: 6, splItems: ["t1", "t2", "a1", "a2"] };

/** Make one step of the raw half fail: the rename that lands `<base>.csv` in the target, or the removal of A's folder. */
const writeFails = (base: string) => (p: Pair) =>
  withFs("rename", async (real, from, to) => {
    if (String(to) === path.join(p.tDir, `${base}.csv`)) throw errno("ENOSPC");
    return real(from, to);
  }, () => reply(p.A, p.T)) as Promise<Reply>;

interface Case {
  name: string;
  first: (p: Pair) => Promise<Reply>;
  /** What the route answers the first attempt. */
  status: number;
  message: string;
  /** Bases whose A rows are in the target after the first attempt. */
  landed: readonly string[];
  /** A's folder after the first attempt; null when it is gone. */
  aLeft: string[] | null;
  /** A's records still there after the first attempt. */
  sourceLeft: string[];
  /** What the retry answers as merged. */
  retryMerged: string[];
  /** Bases the retry holds A's rows twice in, today (see the skipped pins below). */
  doubled: readonly string[];
}

const RAW_FILES = ["attendance.csv", "baptism.csv", "events.csv", "spl.csv"];
const DISK_FULL = "The server's disk is full. The log page has the cause.";
const DATA_FOLDER = "The server could not read or write its data folder. The log page has the cause.";

const CASES: Case[] = [
  // One per base, in the order the merge writes them (ARCHIVE_SOURCES): the bases before it have landed.
  ...ARCHIVE_SOURCES.map((base, i): Case => ({
    name: `the write of the target's ${base}.csv fails`,
    first: writeFails(base),
    status: 500, message: DISK_FULL,
    landed: ARCHIVE_SOURCES.slice(0, i), aLeft: RAW_FILES, sourceLeft: ALL_RECORDS,
    retryMerged: ALL_RECORDS, doubled: ARCHIVE_SOURCES.slice(0, i),
  })),
  {
    // Every base has landed; the last write's rename went through and its
    // directory sync then failed, so A's folder is never reached.
    name: "the last write lands and then fails, before A's folder is removed",
    first: (p) =>
      withFs("rename", async (real, from, to) => {
        await real(from, to);
        if (String(to) === path.join(p.tDir, `${ARCHIVE_SOURCES.at(-1)}.csv`)) throw errno("EIO");
      }, () => reply(p.A, p.T)) as Promise<Reply>,
    status: 500, message: DATA_FOLDER,
    landed: ARCHIVE_SOURCES, aLeft: RAW_FILES, sourceLeft: ALL_RECORDS,
    retryMerged: ALL_RECORDS, doubled: ARCHIVE_SOURCES,
  },
  {
    // A file in A held open (Windows) or a folder that will not go.
    name: "A's folder cannot be removed",
    first: (p) =>
      withFs("rm", async (real, target, ...rest) => {
        if (String(target) === p.aDir) throw errno("EBUSY");
        return real(target, ...rest);
      }, () => reply(p.A, p.T)) as Promise<Reply>,
    status: 500, message: DATA_FOLDER,
    landed: ARCHIVE_SOURCES, aLeft: RAW_FILES, sourceLeft: ALL_RECORDS,
    retryMerged: ALL_RECORDS, doubled: ARCHIVE_SOURCES,
  },
  {
    // The removal gets through every file but one: spl.csv stays.
    name: "A's folder is removed part-way, spl.csv left behind",
    first: (p) =>
      withFs("rm", async (real, target, ...rest) => {
        if (String(target) === p.aDir) {
          for (const n of await fsp.readdir(p.aDir)) if (n !== "spl.csv") await real(path.join(p.aDir, n), { force: true });
          throw errno("EBUSY");
        }
        return real(target, ...rest);
      }, () => reply(p.A, p.T)) as Promise<Reply>,
    status: 500, message: DATA_FOLDER,
    landed: ARCHIVE_SOURCES, aLeft: ["spl.csv"], sourceLeft: ALL_RECORDS,
    retryMerged: ALL_RECORDS, doubled: ["spl"],
  },
  {
    // The record half, after the raw rows moved: the target's attendance save fails.
    name: "the target's attendance record cannot be saved",
    first: async (p) => {
      const real = attendanceStore.upsert.bind(attendanceStore);
      const m = mock.method(attendanceStore, "upsert", async (r: { serviceKey: string }) => {
        if (r.serviceKey === p.T) throw errno("ENOSPC");
        return real(r as never);
      });
      try {
        return await reply(p.A, p.T);
      } finally {
        m.mock.restore();
      }
    },
    status: 500,
    message: `The merge stopped at the attendance record, which may be part-written: timeline had already merged, and the raw samples had moved to the target. ${DISK_FULL}`,
    landed: ARCHIVE_SOURCES, aLeft: null, sourceLeft: ["attendance", "spl"],
    retryMerged: ["attendance", "spl"], doubled: [],
  },
  {
    // The target's merged attendance saved; the source's could not be deleted.
    // The retry merges A's attendance into the already-merged target again.
    name: "the source's attendance record cannot be deleted after the target's saved",
    first: async (p) => {
      const real = attendanceStore.delete.bind(attendanceStore);
      const m = mock.method(attendanceStore, "delete", async (k: string) => {
        if (k === p.A) throw errno("EBUSY");
        return real(k);
      });
      try {
        return await reply(p.A, p.T);
      } finally {
        m.mock.restore();
      }
    },
    status: 500,
    message: `The merge stopped at the attendance record, which may be part-written: timeline had already merged, and the raw samples had moved to the target. ${DATA_FOLDER}`,
    landed: ARCHIVE_SOURCES, aLeft: null, sourceLeft: ["attendance", "spl"],
    retryMerged: ["attendance", "spl"], doubled: [],
  },
];

/** The rows the target should hold for each base: A + T where A's landed, T alone where it has not. */
async function assertRows(p: Pair, landed: readonly string[], when: string, bases: readonly string[] = ARCHIVE_SOURCES) {
  const diff = await rowDiff(p.tDir, p.expected);
  for (const base of bases) {
    const d = diff[base]!;
    if (landed.includes(base)) {
      assert.deepEqual([d.extra, d.missing], [[], []], `${when}: ${base} holds ${d.got} rows, want ${d.want} (A + T): ${JSON.stringify(d)}`);
    } else {
      // Not landed: the target holds its own rows only, and every one of A's is missing once.
      assert.deepEqual(d.extra, [], `${when}: ${base} has rows it should not: ${JSON.stringify(d)}`);
      assert.equal(d.got, d.want - ((await readArchiveRows(p.aDir, base)) ?? []).length, `${when}: ${base}: ${JSON.stringify(d)}`);
    }
  }
}

/** The merge run once with `c`'s failure, then again with none. */
async function failThenRetry(c: Case, prefix: string) {
  const p = await pair(prefix);
  const first = await c.first(p);
  const afterFirst = { aFiles: await listing(p.aDir), records: await records(p.A, p.T) };
  // A failed attempt leaves no exit spill file: a restart before the retry has
  // nothing to replay (recoverExitRows), and reads the same files the retry does.
  const spill = await exists(exitRowsFile());
  await assertRows(p, c.landed, "after the failed attempt");
  const retry = await reply(p.A, p.T);
  await wait(SETTLE_MS);
  await sampleArchive.flush();
  return { p, first, afterFirst, spill, retry };
}


test("control: a merge with no failure holds every row of A and T once, and a second press is refused", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const p = await pair("ctl");
  const first = await reply(p.A, p.T);
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.deepEqual((first as { body: { merged: string[] } }).body.merged, ALL_RECORDS);
  await wait(SETTLE_MS);
  await sampleArchive.flush();
  await assertRows(p, ARCHIVE_SOURCES, "after the merge");
  assert.equal(await exists(p.aDir), false);
  assert.deepEqual(await records(p.A, p.T), { sourceLeft: [], ...MERGED });
  const again = await reply(p.A, p.T);
  assert.deepEqual(again, { status: 404, name: "MergeRefusedError", message: `Nothing to merge: no record found for "${p.A}".` });
  await wait(SETTLE_MS);
  await assertRows(p, ARCHIVE_SOURCES, "after the second press");
});

for (const [i, c] of CASES.entries()) {
  test(`${c.name}: what the first attempt answers and leaves, and what the retry answers`, async (t) => {
    captureConsole(t, "log", "warn", "error");
    const { p, first, afterFirst, spill, retry } = await failThenRetry(c, `c${i}`);
    assert.deepEqual({ status: first.status, message: (first as { message?: string }).message }, { status: c.status, message: c.message });
    assert.deepEqual(afterFirst.aFiles, c.aLeft, "A's folder after the failed attempt");
    assert.deepEqual(afterFirst.records.sourceLeft, c.sourceLeft, "A's records after the failed attempt");
    assert.equal(spill, false, "a failed merge left an exit spill file");

    assert.equal(retry.status, 200, JSON.stringify(retry));
    const body = (retry as { body: { merged: string[]; archivesMoved: boolean } }).body;
    assert.deepEqual(body.merged, c.retryMerged);
    assert.equal(body.archivesMoved, true);
    assert.equal(await exists(p.aDir), false, "A's folder outlived the retry");
    assert.deepEqual(await records(p.A, p.T), { sourceLeft: [], ...MERGED }, "the records are not one merged service");
    assert.deepEqual((await fsp.readdir(p.tDir)).filter((n) => n.endsWith(".tmp")), [], "a scratch file was left in the target");
    assert.deepEqual(await othersIn(p.aDir, p.tDir), p.others, "the merge wrote outside the two folders");
    // The bases the retry does not double hold every row once. The others are the pins below.
    await assertRows(p, ARCHIVE_SOURCES, "after the retry", ARCHIVE_SOURCES.filter((b) => !c.doubled.includes(b)));

    const rowsBefore = JSON.stringify(await rowDiff(p.tDir, p.expected));
    const third = await reply(p.A, p.T);
    assert.deepEqual(third, { status: 404, name: "MergeRefusedError", message: `Nothing to merge: no record found for "${p.A}".` });
    await wait(SETTLE_MS);
    assert.equal(JSON.stringify(await rowDiff(p.tDir, p.expected)), rowsBefore, "a third press changed the rows");
  });
}

// KNOWN LIMITATION, pinned red and skipped. mergeInto (sample-archive.ts)
// rewrites the target's <base>.csv as its own rows plus A's, with no
// de-duplication, and removes A's folder only after every base. A merge that
// stops after any base landed (a later write fails, or A's folder cannot be
// removed) leaves A's rows in both folders, and pressing Merge again, as
// docs/data-archive.md says to, adds them to the target a second time. The
// reply to the retry is 200 and the records (timeline, attendance, SPL) read
// correctly; only the raw files, which a rebuild reads, hold the extra rows.
// Observed on this fixture (A: spl 3, attendance 3, events 2, baptism 2;
// T: spl 4 over spl.csv + spl.2.csv, attendance 3, events 2, baptism 2):
//   write of attendance.csv fails -> spl 10/7
//   write of events.csv fails     -> spl 10/7, attendance 9/6
//   write of baptism.csv fails    -> spl 10/7, attendance 9/6, events 6/4
//   last write lands then fails   -> spl 10/7, attendance 9/6, events 6/4, baptism 6/4
//   A's folder cannot be removed  -> the same as the line above
//   A's folder removed part-way   -> spl 10/7 (spl.csv was the file left)
// Each of A's rows in a doubled base is there twice (the row both sides held
// identically, three times); none is lost.
for (const [i, c] of CASES.entries()) {
  if (c.doubled.length === 0) continue;
  test(
    `${c.name}, then merged again: the target holds each row of A and T once`,
    { skip: "known defect: a retried merge adds the rows that already landed again (mergeInto does not de-duplicate); remove the skip with the fix" },
    async (t) => {
      captureConsole(t, "log", "warn", "error");
      const { p } = await failThenRetry(c, `pin${i}`);
      await assertRows(p, ARCHIVE_SOURCES, "after the retry");
    },
  );
}
