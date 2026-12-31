// merge-marks.ts — the History merges this server began, and the ones it finished.
//
// Beside the archive, never in it, so no export carries it and no archive can plant
// one. It is a lock and a memory: while a merge is `started`, only that same merge
// may touch either recording. It never decides what to move. A merge moves what is
// still in the source's folder, so with this file torn or gone every row still
// arrives once.

import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { DataStore, keepUnreadableEntries, StoreReadError } from "../data-store.js";
import { errorMessage } from "../errors.js";
import { attendanceStore } from "../attendance-store.js";
import { serviceTimelineStore } from "../service-timeline-store.js";
import { splHistoryStore } from "../spl-history-store.js";
import { scrub, scrubCause } from "../scrub.js";
import { isRecord } from "../../types/is-record.js";
import { serviceDirPath } from "./archive-paths.js";
import { ARCHIVE_SOURCES, rolledFiles } from "./archive-rows.js";
import type { ServiceCtx } from "./sample-archive.js";

export interface MergeMark {
  source: ServiceCtx;
  target: ServiceCtx;
  at: string;
  state: "started" | "finished";
  /** Why its last try stopped, as the operator is told it. */
  stopped?: string;
}

const isCtx = (v: unknown) => isRecord(v) && typeof v.serviceKey === "string" && typeof v.serviceDate === "string";
const isMark = (v: unknown) => isRecord(v) && isCtx(v.source) && isCtx(v.target) && (v.state === "started" || v.state === "finished");
const FILE = "history-merges.json";
const store = new DataStore<MergeMark[]>(FILE, [], "runtime", { keep: keepUnreadableEntries(FILE, "archive", (e) => (isMark(e) ? null : "not a merge")) });

/** Set the mark of the merge that takes `sourceKey` away, from the one there; undefined takes it off. Written even when nothing changes: a save that failed may have landed. */
export async function setMark(sourceKey: string, next: (was: MergeMark | undefined) => MergeMark | undefined): Promise<void> {
  await store.update((all) => {
    const was = all.find((m) => m.source.serviceKey === sourceKey);
    const mark = next(was);
    return [...all.filter((m) => m !== was), ...(mark ? [mark] : [])];
  });
}

/** The mark for a merge that begins now, or has just ended. */
export const markOf = (source: ServiceCtx, target: ServiceCtx, state: MergeMark["state"]): MergeMark => ({ source, target, at: new Date().toISOString(), state });

/** Every mark. Throws once the file could not be read, until a restart: which recordings are locked is not known, and no mark can be saved. */
export async function mergeMarks(): Promise<MergeMark[]> {
  const marks = await store.load();
  const failed = store.refusingSaves();
  if (failed) throw new StoreReadError(FILE, failed.cause, "could not be read, so History takes no merge, delete, rebuild or import until it can be and the server has been restarted");
  return marks;
}

/**
 * The merges that are part-way: what every lock asks. One nobody can finish, its
 * source or its target having no record left, is settled here and is not among them.
 */
export async function partWayMerges(): Promise<MergeMark[]> {
  const out: MergeMark[] = [];
  for (const m of await mergeMarks()) if (m.state === "started" && !(await settled(m))) out.push(m);
  return out;
}

/** The services those merges take away, or go into. */
export async function partWayServices(): Promise<Set<string>> {
  return new Set((await partWayMerges()).flatMap((m) => [m.source.serviceKey, m.target.serviceKey]));
}

/**
 * Whether nobody can finish this merge. Its mark then becomes finished when the
 * source has no raw file left, else it is dropped; no recorded file is touched.
 * No while that cannot be told: unread is not gone.
 */
async function settled(m: MergeMark): Promise<boolean> {
  const [a, t] = [m.source.serviceKey, m.target.serviceKey];
  try {
    if ((await hasRecord(a)) && (await hasRecord(t))) return false;
    const dir = serviceDirPath(a, m.source.serviceDate);
    const left = (await Promise.all(ARCHIVE_SOURCES.map((base) => rolledFiles(dir, base)))).flat();
    console.warn(
      `[archive] the merge of ${scrub(a)} into ${scrub(t)} cannot be finished, as one of them has no record any more: ` +
        (left.length ? `its mark is dropped, and ${scrub(left.join(", "))} stay in ${scrub(path.basename(dir))}` : "every raw file had moved, so it is marked finished"),
    );
    // Not saved (a full disk), it is settled again when next asked, and locks nothing meanwhile.
    // Only the mark read above: this is asked outside the History edits' queue too, and a merge may have put its own on since.
    await setMark(a, (was) => (!isDeepStrictEqual(was, m) ? was : left.length ? undefined : markOf(m.source, m.target, "finished"))).catch((err: unknown) =>
      console.warn(`[archive] that could not be saved to ${FILE}: ${scrubCause(errorMessage(err))}`),
    );
    return true;
  } catch (err) {
    console.warn(`[archive] the merge of ${scrub(a)} into ${scrub(t)} stays part-way: ${scrubCause(errorMessage(err))}`);
    return false;
  }
}

/** The recording this one was merged away into: no record of it is here, and its finished marks reach one that has a record. Null when they reach none, as after its target was deleted. */
export async function mergedInto(serviceKey: string, has: (key: string) => boolean | Promise<boolean> = hasRecord): Promise<ServiceCtx | null> {
  const path = (await finishedMerges()).get(serviceKey);
  if (!path || (await has(serviceKey))) return null;
  for (const target of path) if (await has(target.serviceKey)) return target;
  return null;
}

/** For each recording a finished merge took away, the ones its marks lead to in turn, the nearest first. */
export async function finishedMerges(): Promise<Map<string, ServiceCtx[]>> {
  const targets = new Map((await mergeMarks()).filter((m) => m.state === "finished").map((m) => [m.source.serviceKey, m.target]));
  const out = new Map<string, ServiceCtx[]>();
  for (const source of targets.keys()) {
    const path = new Map<string, ServiceCtx>();
    let at = targets.get(source);
    // Each recording once: a damaged file can hold a loop.
    while (at && at.serviceKey !== source && !path.has(at.serviceKey)) {
      path.set(at.serviceKey, at);
      at = targets.get(at.serviceKey);
    }
    out.set(source, [...path.values()]);
  }
  return out;
}

export async function hasRecord(serviceKey: string): Promise<boolean> {
  for (const records of [serviceTimelineStore, attendanceStore, splHistoryStore]) {
    if (await records.get(serviceKey)) return true;
    // Any record it could not read may be this one.
    const failure = records.unreadable();
    if (failure) throw failure;
  }
  return false;
}

/** On start: say each merge a stop left part-way, and why its last try stopped when that is known. */
export async function sayPartWayMerges(): Promise<void> {
  for (const m of await partWayMerges()) {
    console.warn(
      `[archive] a merge of ${scrub(m.source.serviceKey)} into ${scrub(m.target.serviceKey)} stopped part-way. Press Merge again in History to finish it.` +
        (m.stopped ? ` The last try stopped: ${scrub(m.stopped, 400)}` : ""),
    );
  }
}
