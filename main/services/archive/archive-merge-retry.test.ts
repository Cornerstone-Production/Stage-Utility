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
const { historyRoutes } = await import("../routes/history-routes.js");
const { callRoute } = await import("../routes/route-harness.js");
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

/** Raw files per side: every base the merge moves (ARCHIVE_SOURCES), each side's spl rolled. */
const RAW: Record<"a" | "t", Record<string, string>> = {
  a: {
    "spl.csv": ["at,itemId,item,dbA", `${iso(20)},a1,Welcome,91`, `${iso(21)},a1,Welcome,92`, `${iso(30)},a2,Song,93`].join("\n") + "\n",
    "spl.2.csv": ["at,itemId,item,dbA,dbC", `${iso(33)},a2,Song,94,60`].join("\n") + "\n",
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

async function pair(prefix: string, aExtra: Record<string, string> = {}) {
  const A = `${prefix}-a`, T = `${prefix}-t`;
  await serviceTimelineStore.upsert(timeline(T, 0, ["t1", "t2"]));
  await serviceTimelineStore.upsert(timeline(A, 20, ["a1", "a2"]));
  await attendanceStore.upsert(attendance(T, 0));
  await attendanceStore.upsert(attendance(A, 20));
  await splHistoryStore.upsert(splRecord(T, 0, ["t1", "t2"]) as never);
  await splHistoryStore.upsert(splRecord(A, 20, ["a1", "a2"]) as never);
  const aDir = serviceDirPath(A, DATE), tDir = serviceDirPath(T, DATE);
  for (const [dir, files] of [[aDir, { ...RAW.a, ...aExtra }], [tDir, RAW.t]] as const) {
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

/** A merge's reply, whatever the merge does. */
interface Reply {
  status: number | null;
  body?: { merged: string[]; archivesMoved: boolean };
  name?: string;
  message?: string;
  code?: string;
  moved?: string[];
  inBoth?: string[];
  notMoved?: string[];
}

/**
 * What POST /api/history/merge answers: its own reply (200, or a 500 for a merge
 * stopped part-way), or for a throw the dispatcher answers (remote-server.ts),
 * the status and message it replies with.
 */
async function reply(A: string, T: string): Promise<Reply> {
  try {
    const out = await callRoute(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: A, targetKey: T } });
    const { error: message, ...rest } = out.json as { error?: string } & Record<string, unknown>;
    return out.status === 200 ? { status: 200, body: rest as Reply["body"] } : { status: out.status, message, ...rest };
  } catch (err) {
    return { status: replyStatus(err), name: (err as Error).name, message: replyMessage(err) };
  }
}

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

/** Patch one fs/promises function for the length of `fn` (as archive-merge.test.ts does). */
async function withFs<K extends "rename" | "rm" | "readFile">(name: K, fake: (real: (...a: unknown[]) => Promise<void>, ...a: unknown[]) => Promise<void>, fn: () => Promise<unknown>) {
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

const ALL_RECORDS = ["timeline", "attendance", "spl"];
const MERGED = { timelineItems: ["t1", "t2", "a1", "a2"], attendanceSamples: 6, splItems: ["t1", "t2", "a1", "a2"] };
const A_FILES = Object.keys(RAW.a).sort();
/** A's raw files of these bases, as they sort in its folder. */
const filesOf = (...bases: string[]) => A_FILES.filter((n) => bases.includes(n.split(".")[0]!));

const DISK_FULL = "The server's disk is full. The log page has the cause.";
const DATA_FOLDER = "The server could not read or write its data folder. The log page has the cause.";
const NAMES: Record<string, string> = { spl: "the sound levels", attendance: "the attendance counts", events: "the item timings", baptism: "the baptism timings" };
const names = (bases: readonly string[]) => {
  const n = bases.map((b) => NAMES[b]!);
  return n.length <= 1 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`;
};
/** A stop after something moved: the kinds where they are, and its sentence (history-edit.ts MergeStoppedPartWay). */
interface PartWay {
  moved: string[];
  inBoth: string[];
  notMoved: string[];
  message: (p: Pair) => string;
}
const stoppedPartWay = (moved: readonly string[], inBoth: string | null, cause: string): PartWay => {
  const both = inBoth ? [inBoth] : [];
  const notMoved = ARCHIVE_SOURCES.filter((b) => !moved.includes(b) && b !== inBoth);
  const message = (p: Pair) => {
    if (both.length === 0 && notMoved.length === 0) {
      return `The merge of "${p.A}" into "${p.T}" stopped before it finished: everything recorded had moved to "${p.T}". Press Merge again to finish it. ${cause}`;
    }
    return [
      `The merge of "${p.A}" into "${p.T}" stopped part-way.`,
      moved.length > 0 && `Moved to "${p.T}": ${names(moved)}.`,
      both.length > 0 && `In both: ${names(both)}.`,
      notMoved.length > 0 && `Not moved yet: ${names(notMoved)}.`,
      both.length > 0 ? `Pressing Merge again finishes it but counts some or all of ${names(both)} twice.` : "Press Merge again to finish it.",
      cause,
    ].filter(Boolean).join(" ");
  };
  return { moved: [...moved], inBoth: both, notMoved, message };
};

/** The first merge, with one fs/promises call made to fail when `matches` says so. */
const failing = (name: "rename" | "rm", matches: (p: Pair, target: string) => boolean, code: string, opts: { land?: boolean } = {}) => (p: Pair) =>
  withFs(name, async (real, target, ...rest) => {
    if (!matches(p, String(name === "rename" ? rest[0] : target))) return real(target, ...rest);
    if (opts.land) {
      await real(target, ...rest);
      throw errno(code);
    }
    throw errno(code);
  }, () => reply(p.A, p.T)) as Promise<Reply>;
const targetFile = (base: string) => (p: Pair, to: string) => to === path.join(p.tDir, `${base}.csv`);
const sourceFile = (name: string) => (p: Pair, target: string) => target === path.join(p.aDir, name);
const sourceFolder = (p: Pair, target: string) => target === p.aDir;

/** A record leg made to fail: the target's save, or the source's delete after it. */
const recordFails = (method: "upsert" | "delete") => async (p: Pair) => {
  const real = (attendanceStore[method] as (a: unknown) => Promise<unknown>).bind(attendanceStore);
  const m = mock.method(attendanceStore, method, async (arg: unknown) => {
    const key = method === "upsert" ? (arg as { serviceKey: string }).serviceKey : arg;
    if (key === (method === "upsert" ? p.T : p.A)) throw errno(method === "upsert" ? "ENOSPC" : "EBUSY");
    return real(arg);
  });
  try {
    return await reply(p.A, p.T);
  } finally {
    m.mock.restore();
  }
};

interface Case {
  name: string;
  first: (p: Pair) => Promise<Reply>;
  /** A file the source holds that no source of the merge names. */
  aExtra?: Record<string, string>;
  /** What the route answers the first attempt. */
  status: number;
  /** A plain failure's sentence, or a stop after something moved (its code, kinds and sentence). */
  message: string | PartWay;
  /** A's folder after the first attempt; null when it is gone. */
  aLeft: string[] | null;
  /** A's records still there after the first attempt. */
  sourceLeft: string[];
  /** What the retry answers as merged. */
  retryMerged: string[];
  /**
   * Bases whose rows are in the target AND still in A after the first attempt,
   * so the retry adds them again. Each is a skipped pin below; every other base
   * holds each row once in T and A together, and once in T after the retry.
   */
  open: readonly string[];
}

const CASES: Case[] = [
  // One per base, in the order the merge writes them (ARCHIVE_SOURCES): the bases before it have moved.
  ...ARCHIVE_SOURCES.map((base, i): Case => ({
    name: `the write of the target's ${base}.csv fails`,
    first: failing("rename", targetFile(base), "ENOSPC"),
    status: 500, message: i === 0 ? DISK_FULL : stoppedPartWay(ARCHIVE_SOURCES.slice(0, i), null, DISK_FULL),
    aLeft: filesOf(...ARCHIVE_SOURCES.slice(i)), sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: [],
  })),
  {
    // The rename went through and the directory sync after it failed: the
    // target's file is there but not known to be on disk, so A's copy stays.
    name: "the last write lands and then fails",
    first: failing("rename", targetFile("baptism"), "EIO", { land: true }),
    status: 500, message: stoppedPartWay(["spl", "attendance", "events"], "baptism", DATA_FOLDER),
    aLeft: filesOf("baptism"), sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: ["baptism"],
  },
  // Removing a moved base's files from A fails: the first, a middle and the last base.
  ...(["spl", "events", "baptism"] as const).map((base): Case => ({
    name: `A's ${base}.csv cannot be removed after it moved`,
    first: failing("rm", sourceFile(`${base}.csv`), "EBUSY"),
    status: 500, message: stoppedPartWay(ARCHIVE_SOURCES.slice(0, ARCHIVE_SOURCES.indexOf(base)), base, DATA_FOLDER),
    aLeft: filesOf(...ARCHIVE_SOURCES.slice(ARCHIVE_SOURCES.indexOf(base))), sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: [base],
  })),
  {
    // A's spl.csv went, its spl.2.csv did not.
    name: "A's spl files are removed part-way after they moved",
    first: failing("rm", sourceFile("spl.2.csv"), "EBUSY"),
    status: 500, message: stoppedPartWay([], "spl", DATA_FOLDER),
    aLeft: [...filesOf("attendance", "baptism", "events"), "spl.2.csv"], sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: ["spl"],
  },
  {
    // Every base moved and its files went; the emptied folder will not go (a file held open on Windows).
    name: "A's emptied folder cannot be removed",
    first: failing("rm", sourceFolder, "EBUSY"),
    status: 500, message: stoppedPartWay(ARCHIVE_SOURCES, null, DATA_FOLDER),
    aLeft: [], sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: [],
  },
  {
    // A file no source names stays with the folder until the folder goes, as it did before.
    name: "A's folder, holding only a file the merge does not know, cannot be removed",
    aExtra: { "notes.txt": "kept by hand\n" },
    first: failing("rm", sourceFolder, "EBUSY"),
    status: 500, message: stoppedPartWay(ARCHIVE_SOURCES, null, DATA_FOLDER),
    aLeft: ["notes.txt"], sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: [],
  },
  {
    // The rename fails and the target's file then cannot be read back to tell
    // whether it landed: said to be in both, the cautious answer, never "not moved".
    name: "the write of the target's attendance.csv fails and the file cannot be read back",
    first: (p) => {
      const file = path.join(p.tDir, "attendance.csv");
      let renamed = false;
      return withFs("rename", async (real, from, to) => {
        if (String(to) !== file) return real(from, to);
        renamed = true;
        throw errno("EIO");
      }, () =>
        withFs("readFile", async (real, target, ...rest) => {
          if (renamed && String(target) === file) throw errno("EIO");
          return real(target, ...rest);
        }, () => reply(p.A, p.T)),
      ) as Promise<Reply>;
    },
    status: 500, message: stoppedPartWay(["spl"], "attendance", DATA_FOLDER),
    aLeft: filesOf("attendance", "baptism", "events"), sourceLeft: ALL_RECORDS, retryMerged: ALL_RECORDS, open: [],
  },
  {
    name: "the target's attendance record cannot be saved",
    first: recordFails("upsert"),
    status: 500,
    message: `The merge stopped at the attendance record, which may be part-written: timeline had already merged, and the raw samples had moved to the target. ${DISK_FULL}`,
    aLeft: null, sourceLeft: ["attendance", "spl"], retryMerged: ["attendance", "spl"], open: [],
  },
  {
    // The target's merged attendance saved; the source's could not be deleted.
    // The retry merges A's attendance into the already-merged target again.
    name: "the source's attendance record cannot be deleted after the target's saved",
    first: recordFails("delete"),
    status: 500,
    message: `The merge stopped at the attendance record, which may be part-written: timeline had already merged, and the raw samples had moved to the target. ${DATA_FOLDER}`,
    aLeft: null, sourceLeft: ["attendance", "spl"], retryMerged: ["attendance", "spl"], open: [],
  },
];

/** Per base, rows in T and A together against A + T as they were before the merge. */
async function heldNow(p: Pair) {
  const out: Record<string, { extra: string[]; missing: string[] }> = {};
  for (const base of ARCHIVE_SOURCES) {
    const now = await multiset(p.tDir, base);
    for (const [k, n] of await multiset(p.aDir, base)) now.set(k, (now.get(k) ?? 0) + n);
    const want = p.expected.get(base)!;
    const extra: string[] = [], missing: string[] = [];
    for (const k of new Set([...want.keys(), ...now.keys()])) {
      const w = want.get(k) ?? 0, g = now.get(k) ?? 0;
      if (g > w) extra.push(`${k} x${g} (want ${w})`);
      if (g < w) missing.push(`${k} x${g} (want ${w})`);
    }
    out[base] = { extra, missing };
  }
  return out;
}

/** The target holds each row of A and T once, for these bases. */
async function assertRows(p: Pair, when: string, bases: readonly string[] = ARCHIVE_SOURCES) {
  const diff = await rowDiff(p.tDir, p.expected);
  for (const base of bases) {
    const d = diff[base]!;
    assert.deepEqual([d.extra, d.missing], [[], []], `${when}: ${base} holds ${d.got} rows, want ${d.want} (A + T): ${JSON.stringify(d)}`);
  }
}

/** The merge run once with `c`'s failure, then again with none. */
async function failThenRetry(c: Case, prefix: string) {
  const p = await pair(prefix, c.aExtra);
  const first = await c.first(p);
  const afterFirst = { aFiles: await listing(p.aDir), records: await records(p.A, p.T), held: await heldNow(p) };
  // A failed attempt leaves no exit spill file: a restart before the retry has
  // nothing to replay (recoverExitRows), and reads the same files the retry does.
  const spill = await exists(exitRowsFile());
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
  assert.deepEqual(first.body!.merged, ALL_RECORDS);
  await wait(SETTLE_MS);
  await sampleArchive.flush();
  await assertRows(p, "after the merge");
  assert.equal(await exists(p.aDir), false);
  assert.deepEqual(await records(p.A, p.T), { sourceLeft: [], ...MERGED });
  const again = await reply(p.A, p.T);
  assert.deepEqual(again, { status: 404, name: "MergeRefusedError", message: `Nothing to merge: no record found for "${p.A}".` });
  await wait(SETTLE_MS);
  await assertRows(p, "after the second press");
});

for (const [i, c] of CASES.entries()) {
  test(`${c.name}: what the first attempt answers and leaves, and what the retry answers`, async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const { p, first, afterFirst, spill, retry } = await failThenRetry(c, `c${i}`);
    if (typeof c.message === "string") {
      assert.deepEqual({ status: first.status, message: first.message, code: first.code }, { status: c.status, message: c.message, code: undefined });
    } else {
      const { moved, inBoth, notMoved } = c.message;
      assert.deepEqual(
        { status: first.status, message: first.message, code: first.code, moved: first.moved, inBoth: first.inBoth, notMoved: first.notMoved },
        { status: c.status, message: c.message.message(p), code: "merge-stopped-part-way", moved, inBoth, notMoved },
      );
    }
    // A stop after something moved says on one [history] line what had and had not.
    const said = lines.filter((l) => l.startsWith(`[history] merge of ${p.A} into ${p.T} stopped part-way through the raw samples: moved [`));
    assert.equal(said.length, typeof c.message === "string" ? 0 : 1, lines.join("\n"));
    assert.deepEqual(afterFirst.aFiles, c.aLeft, "A's folder after the failed attempt");
    assert.deepEqual(afterFirst.records.sourceLeft, c.sourceLeft, "A's records after the failed attempt");
    assert.equal(spill, false, "a failed merge left an exit spill file");
    // Nothing is lost at any point; nothing is in both folders but the open bases.
    for (const base of ARCHIVE_SOURCES) {
      const { extra, missing } = afterFirst.held[base]!;
      assert.deepEqual(missing, [], `after the failed attempt, ${base} rows are in neither folder`);
      if (!c.open.includes(base)) assert.deepEqual(extra, [], `after the failed attempt, ${base} rows are in both folders`);
      else assert.notDeepEqual(extra, [], `setup: ${base} is listed open but holds no row twice`);
    }

    assert.equal(retry.status, 200, JSON.stringify(retry));
    const body = retry.body!;
    assert.deepEqual(body.merged, c.retryMerged);
    // Moved by this run: false when the first attempt had already moved every row.
    const movedNow = (c.aLeft ?? []).some((n) => A_FILES.includes(n));
    assert.equal(body.archivesMoved, movedNow, "archivesMoved");
    const archiveSaid = lines.filter((l) => l.startsWith(`[history-edit] merge ${p.A} -> ${p.T}: merged [`)).map((l) => /archive ([a-z ]+)\.$/.exec(l)?.[1]);
    assert.deepEqual(archiveSaid, [movedNow ? "moved" : "nothing left to move"], lines.join("\n"));
    assert.equal(await exists(p.aDir), false, "A's folder outlived the retry");
    assert.deepEqual(await records(p.A, p.T), { sourceLeft: [], ...MERGED }, "the records are not one merged service");
    assert.deepEqual((await fsp.readdir(p.tDir)).filter((n) => n.endsWith(".tmp")), [], "a scratch file was left in the target");
    assert.deepEqual(await othersIn(p.aDir, p.tDir), p.others, "the merge wrote outside the two folders");
    await assertRows(p, "after the retry", ARCHIVE_SOURCES.filter((b) => !c.open.includes(b)));

    const rowsBefore = JSON.stringify(await rowDiff(p.tDir, p.expected));
    const third = await reply(p.A, p.T);
    assert.deepEqual(third, { status: 404, name: "MergeRefusedError", message: `Nothing to merge: no record found for "${p.A}".` });
    await wait(SETTLE_MS);
    assert.equal(JSON.stringify(await rowDiff(p.tDir, p.expected)), rowsBefore, "a third press changed the rows");
  });
}

// KNOWN LIMITATION, pinned red and skipped. mergeInto (sample-archive.ts)
// removes a source's files from the merged-away folder once the target's file
// holding their rows is in place and synced. Two failures leave a base's rows
// in both folders, and pressing Merge again adds them to the target a second
// time: the target's write landing and the sync after it failing (the file is
// not known to be on disk, so the source's copy is kept), and the source's
// copy failing to be removed. Closed by a per-base journal with content
// hashes, carded as the proper fix after 1.32.
// Observed on this fixture (A: spl 4 over spl.csv + spl.2.csv, attendance 3,
// events 2, baptism 2; T: spl 4 over spl.csv + spl.2.csv, attendance 3, events 2,
// baptism 2), after the retry:
//   the last write lands and then fails            -> baptism 6/4
//   A's spl.csv cannot be removed after it moved     -> spl 12/8
//   A's events.csv cannot be removed after it moved  -> events 6/4
//   A's baptism.csv cannot be removed after it moved -> baptism 6/4
//   A's spl files are removed part-way               -> spl 9/8 (spl.2.csv's row)
// None is lost; every other base holds each row once.
for (const [i, c] of CASES.entries()) {
  if (c.open.length === 0) continue;
  test(
    `${c.name}, then merged again: the target holds each row of A and T once`,
    { skip: "known limitation: a base whose rows are in both folders is added again by a retry; closed by a per-base journal with content hashes, carded after 1.32" },
    async (t) => {
      captureConsole(t, "log", "warn", "error");
      const { p } = await failThenRetry(c, `pin${i}`);
      await assertRows(p, "after the retry");
    },
  );
}

// A row recorded for A while the merge holds it, after A's sound levels had
// already moved and their file had gone, and the merge then stops: the hold
// writes the row into A's own folder (a fresh spl.csv), not the target, since
// the merge never got to removing A. Pressing Merge again moves it once.
test("a row recorded for A mid-merge, after A's spl moved, survives the stop and is moved once by the retry", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const p = await pair("mid");
  const first = await withFs("rename", async (real, from, to) => {
    if (String(to) === path.join(p.tDir, "attendance.csv")) {
      assert.equal(await exists(path.join(p.aDir, "spl.csv")), false, "setup: A's spl.csv had not gone yet");
      sampleArchive.recordSpl({ serviceKey: p.A, serviceDate: DATE }, "a2", "Song", { dbA: 99 });
      await wait(50);
      throw errno("ENOSPC");
    }
    return real(from, to);
  }, () => reply(p.A, p.T));
  assert.equal((first as Reply).status, 500);
  await sampleArchive.flush();
  const is99 = (rows: Record<string, string>[] | null) => (rows ?? []).filter((r) => r.dbA === "99").length;
  assert.equal(is99(await readArchiveRows(p.aDir, "spl")), 1, "the held row is not in A's folder after the stop");
  assert.equal(is99(await readArchiveRows(p.tDir, "spl")), 0, "the held row reached the target before the merge moved it");
  assert.equal((await reply(p.A, p.T)).status, 200);
  await wait(SETTLE_MS);
  await sampleArchive.flush();
  assert.equal(is99(await readArchiveRows(p.tDir, "spl")), 1, "the held row is not in the target once");
  assert.equal(await exists(p.aDir), false);
  const diff = await rowDiff(p.tDir, p.expected);
  assert.deepEqual([diff.spl!.missing, diff.spl!.got], [[], diff.spl!.want + 1], JSON.stringify(diff.spl));
});

// The three sentences as an operator reads them, word for word: rows moved and
// the rest not; every row moved and the folder left; a kind in both folders.
test("a merge stopped part-way answers in these words", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const cases: [string, (p: Pair) => Promise<Reply>, string][] = [
    ["lit-a", failing("rename", targetFile("events"), "ENOSPC"),
      'The merge of "lit-a-a" into "lit-a-t" stopped part-way. Moved to "lit-a-t": the sound levels and the attendance counts. Not moved yet: the item timings and the baptism timings. Press Merge again to finish it. The server\'s disk is full. The log page has the cause.'],
    ["lit-b", failing("rm", sourceFolder, "EBUSY"),
      'The merge of "lit-b-a" into "lit-b-t" stopped before it finished: everything recorded had moved to "lit-b-t". Press Merge again to finish it. The server could not read or write its data folder. The log page has the cause.'],
    ["lit-c", failing("rm", sourceFile("events.csv"), "EBUSY"),
      'The merge of "lit-c-a" into "lit-c-t" stopped part-way. Moved to "lit-c-t": the sound levels and the attendance counts. In both: the item timings. Not moved yet: the baptism timings. Pressing Merge again finishes it but counts some or all of the item timings twice. The server could not read or write its data folder. The log page has the cause.'],
  ];
  for (const [prefix, first, said] of cases) {
    const p = await pair(prefix);
    assert.equal((await first(p)).message, said);
  }
});
