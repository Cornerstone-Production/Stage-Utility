// merge-pair.ts: recorded services with raw files, for a test of a History merge.
//
//   tempDataDir("…", { home: true });
//   const { recorded, rowsIn, merge, onFsCall } = await import("../fixtures/merge-pair.js");
//   await recorded("t", 0);
//   await recorded("a", 20);
//   const want = await rowsIn("a", "t");
//   await merge("a", "t");
//   assert.deepEqual(await rowsIn("t"), want);
//
// It loads the stores, so it is imported after tempDataDir().
//
// EVERY ROW IS COUNTED. `rowsIn` gives one line per row, so a row lost and a row
// doubled both show in a deepEqual, and `recorded` writes a row twice in one file and
// one row into every service, which a count by distinct rows would not see.

import { mock } from "node:test";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";

import { archiveRoot, serviceDirPath } from "../archive/archive-paths.js";
import { ARCHIVE_SOURCES, readArchiveRows } from "../archive/archive-rows.js";
import { attendanceStore } from "../attendance-store.js";
import { canonicalJson } from "../canonical-json.js";
import { replyMessage, replyStatus } from "../reply-error.js";
import { historyRoutes } from "../routes/history-routes.js";
import { callRoute } from "../routes/route-harness.js";
import { serviceTimelineStore } from "../service-timeline-store.js";
import { splHistoryStore } from "../spl-history-store.js";
import { attendanceRecord, splItem, splRecord, timelineItem, timelineRecord } from "./history-records.js";

export const DATE = "2026-09-20";
/** The instant `min` minutes after the first service began. */
export const at = (min: number): string => new Date(Date.parse(`${DATE}T14:00:00.000Z`) + min * 60_000).toISOString();
export const ctx = (serviceKey: string) => ({ serviceKey, serviceDate: DATE });
export const dirOf = (serviceKey: string): string => serviceDirPath(serviceKey, DATE);
/** The merges this server knows of (merge-marks.ts). */
export const MARKS = path.join(process.env.STAGE_UTILITY_DATA!, "history-merges.json");

/** The raw files of a service that began at minute `m`: sound over two files with different columns. */
function rawFiles(key: string, m: number): Record<string, string> {
  const twin = `${at(3)},,x,70`; // twice in the file, and in every service
  const lines = (...l: string[]) => l.join("\n") + "\n";
  return {
    "spl.csv": lines("at,itemId,item,dbA", `${at(m)},${key}0,x,80`, twin, twin),
    "spl.2.csv": lines("at,itemId,item,dbA,dbC", `${at(m + 1)},${key}0,x,81,60`),
    "attendance.csv": lines("at,attendance,occupancy", `${at(m)},1,5`),
    "events.csv": lines("at,source,kind,detail,itemId,plannedLengthSec,preService", `${at(m)},pco,item,x,${key}0,60,false`),
    "baptism.csv": lines("at,event", `${at(m)},start`, `${at(m)},start`),
  };
}

/** A finished service of ten minutes: its three records, and `raw` in its folder. */
export async function recorded(serviceKey: string, startMin: number, { title = "Sunday", raw = rawFiles(serviceKey, startMin) }: { title?: string; raw?: Record<string, string> } = {}): Promise<void> {
  const span = { ...ctx(serviceKey), planTitle: title, startedAt: at(startMin), endedAt: at(startMin + 10), serviceTimeStartsAt: at(startMin) };
  const item = { itemId: `${serviceKey}0`, startedAt: at(startMin), endedAt: at(startMin + 5) };
  await serviceTimelineStore.upsert(timelineRecord({ ...span, items: [timelineItem(item)] }));
  // One reading, fewer than the raw rows hold: a rebuild is not turned away for finding less.
  await splHistoryStore.upsert(splRecord({ ...span, items: [splItem({ ...item, metrics: { dbA: { max: 80, avg: null, leq: 80, count: 1 } }, sampleCount: 1 })] }));
  await attendanceStore.upsert(
    attendanceRecord({ ...span, serviceStartedAt: at(startMin), samples: [{ t: at(startMin), attendance: 1, occupancy: 1 }], attendanceBaseline: 0, totalAttendance: 1 }),
  );
  await fsp.mkdir(dirOf(serviceKey), { recursive: true });
  for (const [name, text] of Object.entries(raw)) await fsp.writeFile(path.join(dirOf(serviceKey), name), text);
}

/** Every raw row these services hold together, one line each, sorted. A cell with nothing in it is left out. */
export async function rowsIn(...serviceKeys: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const key of serviceKeys) {
    for (const base of ARCHIVE_SOURCES) {
      for (const row of (await readArchiveRows(dirOf(key), base)) ?? []) {
        out.push(`${base} ${canonicalJson(Object.fromEntries(Object.entries(row).filter(([, v]) => v !== "")))}`);
      }
    }
  }
  return out.sort();
}

/** Every file in these services' folders with its text, `a/spl.csv`; none for a folder that is not there. */
export async function filesIn(...serviceKeys: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of serviceKeys) {
    const names = await fsp.readdir(dirOf(key)).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? [] : Promise.reject(err)));
    for (const name of names.sort()) out[`${key}/${name}`] = await fsp.readFile(path.join(dirOf(key), name), "utf8");
  }
  return out;
}

/** Which records this service has. */
export async function recordsOf(serviceKey: string): Promise<string[]> {
  const stores = { attendance: attendanceStore, sound: splHistoryStore, timeline: serviceTimelineStore };
  const out: string[] = [];
  for (const [name, store] of Object.entries(stores)) if (await store.get(serviceKey)) out.push(name);
  return out;
}

/** The marks on disk, `a into t: started`, the newest last. */
export async function marksOnDisk(): Promise<string[]> {
  const all = JSON.parse(await fsp.readFile(MARKS, "utf8")) as { source?: { serviceKey: string }; target?: { serviceKey: string }; state: string }[];
  return all.map((m) => `${m.source?.serviceKey} into ${m.target?.serviceKey}: ${m.state}`);
}

/** What pressing Merge answers. `message` is the sentence the page shows when it is not a 200. */
export interface MergeAnswer {
  status: number;
  message?: string;
  [field: string]: unknown;
}

export async function merge(sourceKey: string, targetKey: string): Promise<MergeAnswer> {
  try {
    const { status, json } = await callRoute(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey, targetKey } });
    const { error, ...rest } = json as Record<string, unknown>;
    return { status: status!, ...(error === undefined ? {} : { message: String(error) }), ...rest };
  } catch (err) {
    return { status: replyStatus(err), message: replyMessage(err) };
  }
}

/** One call the code made: `rename a/spl.csv -> t/spl.101.csv`. */
export interface FsCall {
  name: string;
  /** Its paths under the data dir, services by their keys, a scratch file's number left out. */
  text: string;
  act: () => Promise<unknown>;
}
type FsName = "open" | "rename" | "rm" | "rmdir" | "mkdir" | "readFile" | "readdir" | "lstat";
export const WRITES: FsName[] = ["mkdir", "open", "rename", "rm", "rmdir"];

/**
 * Run `fn` with `hook` in place of each of these fs/promises calls that names one of
 * the services' folders, the folder they are in (`open archive`), the one files are set aside in or the marks file. The hook answers for the call: `call.act()`
 * makes it, a throw fails it.
 */
export async function onFsCall<T>(names: FsName[], serviceKeys: string[], hook: (call: FsCall) => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const folders = serviceKeys.map((key) => [path.basename(dirOf(key)), key] as const);
  const data = process.env.STAGE_UTILITY_DATA!;
  const said = (file: string) => {
    let text = path.relative(data, file).replace(/^archive\//, "").replace(/\.\d+\.\d+\.tmp$/, ".tmp");
    for (const [folder, key] of folders) if (text === folder || text.startsWith(`${folder}/`)) text = key + text.slice(folder.length);
    return text;
  };
  const mocks = names.map((name) => {
    const real = (fsp[name] as (...args: unknown[]) => Promise<unknown>).bind(fsp);
    return mock.method(fsp, name, (async (...args: unknown[]) => {
      const paths = args.filter((a): a is string => typeof a === "string" && path.isAbsolute(a));
      if (!paths.some((p) => p === archiveRoot() || path.basename(p) === "archive-set-aside" || path.basename(p).includes(path.basename(MARKS)) || folders.some(([folder]) => p.split(path.sep).includes(folder)))) return real(...args);
      return hook({ name, text: `${name} ${paths.map(said).join(" -> ")}`, act: () => real(...args) });
    }) as never);
  });
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    for (const m of mocks) m.mock.restore();
    syncBuiltinESMExports();
  }
}

export const errno = (code: string): Error => Object.assign(new Error(`${code}: injected`), { code });
