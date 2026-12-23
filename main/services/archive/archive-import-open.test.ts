// An archive import wrote over a service that was still recording. With
// Replace mine, or for a service it took for new, it replaced that service's
// raw files and records with the archive's: every row recorded since the
// archive was taken was gone (on a real server, a 246 s hole in spl.csv and
// attendance.csv, answered 200 with no line in the log), and the recorder's
// next save wrote its own record back over the one imported.
//
// A service whose recording is open is now left out of the import, in every
// mode, and the result names it: a recorder's open record of it, the people
// count still sampling it after it ended (the attendance taper), or a baptism
// session started on it and not finished. The rest of the archive imports.
//
// Driven through the real import and inspect routes, with the real recorders
// opened by a live tick and rows written through the real sampleArchive entry
// points. Each recorder's debounced save is cancelled after a tick, so the
// stores hold only what the test puts there and a timer cannot change them
// between the two snapshots a test compares.

import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { strToU8, unzipSync, zipSync } from "fflate";

import { captureConsole } from "../fixtures/capture-console.js";
import { feedLiveTick, loadLiveConsumers, makeLive } from "../fixtures/live-dto.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("archive-import-open-", { home: true });

const { archiveRoutes } = await import("../routes/archive-routes.js");
const { callRoute } = await import("../routes/route-harness.js");
const { buildArchive } = await import("./archive-bundle.js");
const { sampleArchive } = await import("./sample-archive.js");
const { serviceDirPath, serviceDirName } = await import("./archive-paths.js");
const { readArchiveRows } = await import("./archive-rows.js");
const { canonicalJson } = await import("../canonical-json.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { attendanceStore } = await import("../attendance-store.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { stageController } = await import("../stage-controller.js");
const { splRecorder } = await import("../spl-recorder.js");
const { attendanceRecorder } = await import("../attendance-recorder.js");
const { serviceTimelineRecorder } = await import("../service-timeline-recorder.js");
const { baptismTimerService } = await import("../baptism-timer-service.js");
const { baptismStore } = await import("../baptism-store.js");
const { DEFAULT_TAPER_WINDOW } = await import("../settings-store.js");
const { clockOf } = await import("../app-timezone.js");
await loadLiveConsumers();

type Rec = { serviceKey: string; serviceDate: string; planTitle?: string | null };
type Recorder = { getOpenRecord(): Rec | null; forget(key: string): boolean; cancelPersist(): void };
const RECORDERS = [splRecorder, attendanceRecorder, serviceTimelineRecorder] as unknown as Recorder[];
const STORES = [splHistoryStore, attendanceStore, serviceTimelineStore] as unknown as {
  get(k: string): Promise<Rec | null>;
  upsert(r: Rec): Promise<void>;
  delete(k: string): Promise<unknown>;
}[];

interface Outcome {
  added: string[];
  skipped: string[];
  merged: string[];
  replaced: string[];
  leftOut: { serviceKey: string; serviceDate: string; label: string | null; reason: string }[];
}

let n = 0;
/** A fresh plan, so no test resumes another's service. */
const nextPlan = () => `pOpen${++n}`;

/** Cancel each recorder's debounced save: the stores hold what the test puts there. */
function quiet(): void {
  for (const r of RECORDERS) r.cancelPersist();
}

/** One live tick on `planId`: the three recorders open (or keep) its record. */
async function tick(planId: string): Promise<{ key: string; date: string }> {
  (stageController as unknown as { getState(): unknown }).getState = () => ({
    serviceTypeId: "st1",
    serviceTypeName: "Sunday",
    planId,
    planTitle: "Live",
    planSeriesTitle: null,
  });
  const now = new Date().toISOString();
  await feedLiveTick(
    makeLive({
      mode: "item",
      currentItemId: "i1",
      label: "Song",
      liveStartAt: now,
      serverNow: now,
      currentItemTitle: "Song",
      serviceTimeId: "t1",
    }),
  );
  quiet();
  const open = splRecorder.getOpenRecord() as Rec | null;
  assert.ok(open, "the tick opened no record");
  return { key: open.serviceKey, date: open.serviceDate };
}

/** Each recorder lets go of `key`, and the baptism timer is put back to idle. */
function release(t: TestContext, key: string): void {
  t.after(() => {
    for (const r of RECORDERS) r.forget(key);
    baptismTimerService.reset();
  });
}

const spl = (key: string, date: string, v: number) => sampleArchive.recordSpl({ serviceKey: key, serviceDate: date }, "i1", "Song", { dbA: v });
const people = (key: string, date: string, v: number) =>
  sampleArchive.recordAttendance({ serviceKey: key, serviceDate: date }, { attendance: v, occupancy: v, rawAttendance: v });

/** The three stores' records of a service, as this box holds them, retitled. */
async function retitle(records: Rec[], planTitle: string): Promise<void> {
  for (const [i, r] of records.entries()) await STORES[i]!.upsert({ ...r, planTitle } as Rec);
}

/** The recorders' own copies of their open records: what this box is recording. */
function recorded(): Rec[] {
  return RECORDERS.map((r) => structuredClone(r.getOpenRecord()!));
}

const OTHER_DATE = "2026-10-04";
/** A closed service no recorder holds, as an SPL record. */
function closedSpl(key: string, date: string, planTitle: string): Rec {
  return {
    serviceKey: key, serviceTypeId: "st1", serviceTypeName: "Sunday", planId: "pX", planTitle, seriesTitle: null,
    serviceDate: date, serviceTimeId: "t1", serviceTimeStartsAt: null, meterId: null, metricKey: null,
    startedAt: `${date}T09:00:00.000Z`, endedAt: `${date}T10:00:00.000Z`, items: [],
  } as Rec;
}

/**
 * Archive `live` as it stands (two rows of each), and a closed service `other`
 * beside it; then recording goes on (two rows more) and this box's copies of
 * both come to differ from the archive's, so Merge and Replace apply to them.
 */
async function archiveTakenMidService(live: { key: string; date: string }, other: string, records: Rec[]): Promise<Uint8Array> {
  await retitle(records, "Archived");
  await splHistoryStore.upsert(closedSpl(other, OTHER_DATE, "Archived") as never);
  spl(live.key, live.date, 80);
  spl(live.key, live.date, 81);
  people(live.key, live.date, 10);
  spl(other, OTHER_DATE, 60);
  await sampleArchive.flush();
  const zip = await buildArchive();
  spl(live.key, live.date, 82);
  spl(live.key, live.date, 83);
  people(live.key, live.date, 11);
  spl(other, OTHER_DATE, 61);
  await sampleArchive.flush();
  await retitle(records, "Local");
  await splHistoryStore.upsert(closedSpl(other, OTHER_DATE, "Local") as never);
  return zip;
}

/** Every raw file and every record of a service, as text. */
async function snapshot(key: string, date: string): Promise<{ files: Record<string, string>; records: string }> {
  await sampleArchive.flush();
  const dir = serviceDirPath(key, date);
  const files: Record<string, string> = {};
  for (const f of (await fsp.readdir(dir)).sort()) files[f] = await fsp.readFile(path.join(dir, f), "utf8");
  const records = canonicalJson(await Promise.all(STORES.map((s) => s.get(key))));
  return { files, records };
}

async function importAs(zip: Uint8Array, mode?: "skip" | "merge" | "replace"): Promise<Outcome> {
  const res = await callRoute(archiveRoutes, "/api/archive/import", {
    method: "POST",
    raw: zip,
    headers: mode ? { "x-archive-mode": mode } : {},
  });
  assert.equal(res.status, 200, res.body);
  return res.json as Outcome;
}

const leftOut = (o: Outcome) => (o.leftOut ?? []).map((s) => `${s.serviceKey} ${s.reason}`);
const splRowsOf = async (key: string, date: string) =>
  ((await readArchiveRows(serviceDirPath(key, date), "spl")) ?? []).map((r) => r.dbA).sort();

for (const mode of ["replace", "merge"] as const) {
  test(`${mode}: a service with an open record is left out whole, and the rest imports`, async (t) => {
    const lines = captureConsole(t, "log", "warn", "error", "info");
    const live = await tick(nextPlan());
    release(t, live.key);
    const other = `st1:pOther-${mode}:t1`;
    // A baptism session of the live service in the archive, which this box no longer has.
    const session = { id: `b-${mode}`, startedAt: `${live.date}T09:10:00.000Z`, finishedAt: `${live.date}T09:20:00.000Z`, people: [], serviceKey: live.key };
    await baptismStore.addSession(session as never);
    const zip = await archiveTakenMidService(live, other, recorded());
    await baptismStore.deleteSession(session.id);
    const before = await snapshot(live.key, live.date);
    const inspected = await callRoute(archiveRoutes, "/api/archive/inspect", { method: "POST", raw: zip });
    const plan = inspected.json as { newBaptismSessions: number; openServices: { serviceKey: string; newBaptismSessions: number }[] };

    const out = await importAs(zip, mode);

    // The preview's count less the left-out service's sessions is what the import added.
    assert.deepEqual(plan.openServices.map((s) => `${s.serviceKey} ${s.newBaptismSessions}`), [`${live.key} 1`]);
    assert.equal((out as unknown as { baptismSessionsAdded: number }).baptismSessionsAdded, plan.newBaptismSessions - 1);
    assert.deepEqual(await snapshot(live.key, live.date), before, "the live service's raw files or records changed");
    assert.deepEqual(leftOut(out), [`${live.key} recording`]);
    const entry = out.leftOut[0]!;
    assert.equal(entry.serviceDate, live.date);
    assert.equal(entry.label, "Archived", "the left-out entry does not name the service");
    assert.ok(!(await baptismStore.listSessions()).some((x) => x.id === session.id), "the live service's baptism session was imported");
    for (const list of [out.added, out.merged, out.replaced, out.skipped]) assert.ok(!list.includes(live.key), JSON.stringify(out));
    // The other service is imported as it always was.
    assert.deepEqual(mode === "replace" ? out.replaced : out.merged, [other]);
    assert.deepEqual(await splRowsOf(other, OTHER_DATE), mode === "replace" ? ["60"] : ["60", "61"]);
    if (mode === "replace") assert.equal((await splHistoryStore.get(other))!.planTitle, "Archived");
    assert.ok(
      lines.some((l) => l.startsWith(`[archive] import: left out ${live.key} (${live.date}): it is recording right now`)),
      lines.join("\n"),
    );
  });
}

test("a service not yet in the stores, whose recorder has it open, is not added", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const records = recorded();
  await retitle(records, "Archived");
  spl(live.key, live.date, 70);
  await sampleArchive.flush();
  const zip = await buildArchive();
  // This box has not saved the record yet: the recorder alone holds it.
  for (const s of STORES) await s.delete(live.key);
  spl(live.key, live.date, 71);
  const before = await snapshot(live.key, live.date);

  const out = await importAs(zip);

  assert.deepEqual(leftOut(out), [`${live.key} recording`]);
  assert.deepEqual(out.added, []);
  assert.deepEqual(await snapshot(live.key, live.date), before);
  for (const s of STORES) assert.equal(await s.get(live.key), null, "a record was written for it");
});

test("a service with a baptism session started and not finished is left out, though no recorder has it open", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  baptismTimerService.start();
  assert.equal(baptismTimerService.getState().serviceKey, live.key);
  const zip = await archiveTakenMidService(live, "st1:pOther-baptism:t1", recorded());
  // The recording has ended; the baptism session has not.
  for (const r of RECORDERS) r.forget(live.key);
  const before = await snapshot(live.key, live.date);

  const out = await importAs(zip, "replace");

  assert.deepEqual(leftOut(out), [`${live.key} baptism`]);
  assert.deepEqual(await snapshot(live.key, live.date), before);
});

test("a service whose baptism session was finished is replaced as before", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  baptismTimerService.start();
  const zip = await archiveTakenMidService(live, "st1:pOther-finished:t1", recorded());
  for (const r of RECORDERS) r.forget(live.key);
  baptismTimerService.finish();

  const out = await importAs(zip, "replace");

  assert.deepEqual(leftOut(out), []);
  assert.ok(out.replaced.includes(live.key), JSON.stringify(out));
  assert.deepEqual(await splRowsOf(live.key, live.date), ["80", "81"]);
  assert.equal((await splHistoryStore.get(live.key))!.planTitle, "Archived");
});

test("a service still counting people after it ended (the taper) is left out, with when it ended and when the count stops", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const zip = await archiveTakenMidService(live, "st1:pOther-taper:t1", recorded());
  // The service ends: the attendance recorder closes its record and samples
  // on into it as the room empties, saving it over the store's.
  (attendanceRecorder as unknown as { finalizeRecord(): void }).finalizeRecord();
  quiet();
  for (const r of [splRecorder, serviceTimelineRecorder] as unknown as Recorder[]) r.forget(live.key);
  assert.ok(attendanceRecorder.isSampling());
  const before = await snapshot(live.key, live.date);

  const out = await importAs(zip, "replace");

  assert.deepEqual(leftOut(out), [`${live.key} taper`]);
  assert.deepEqual(await snapshot(live.key, live.date), before);
  // The service's own end, and that end plus the taper window.
  const endedAt = (attendanceRecorder as unknown as { current: { endedAt: string } }).current.endedAt;
  const entry = out.leftOut[0] as unknown as { endedAt: string; countingUntil: string };
  assert.equal(entry.endedAt, endedAt);
  assert.equal(Date.parse(entry.countingUntil) - Date.parse(endedAt), DEFAULT_TAPER_WINDOW.postMin * 60_000);
  assert.ok(
    lines.some((l) =>
      l.includes(
        `left out ${live.key} (${live.date}): it ended at ${clockOf(Date.parse(endedAt))} and is still counting attendance until ` +
          `${clockOf(Date.parse(entry.countingUntil))}, so none of it was imported; import the archive again after that.`,
      ),
    ),
    lines.join("\n"),
  );
});

test("a service that goes live after the import planned it, before its files, is left out", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  // Not open when the import plans: a closed record here, and one in the archive.
  const planId = nextPlan();
  const live = await tick(planId);
  const records = recorded();
  for (const r of RECORDERS) r.forget(live.key);
  release(t, live.key);
  const other = "st1:pOther-late:t1";
  const zip = await archiveTakenMidService(live, other, records);

  // The other service sorts first. While its files are written, the live one starts.
  const otherDir = serviceDirPath(other, OTHER_DATE);
  const realRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to).startsWith(otherDir + path.sep)) {
      fired = true;
      await tick(planId);
      assert.equal(splRecorder.getOpenRecord()?.serviceKey, live.key, "the tick did not open the service");
      spl(live.key, live.date, 84);
    }
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  let out: Outcome;
  try {
    out = await importAs(zip, "replace");
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(fired, "the hook never fired");
  assert.deepEqual(leftOut(out), [`${live.key} recording`]);
  assert.deepEqual(out.replaced, [other]);
  assert.deepEqual(await splRowsOf(live.key, live.date), ["80", "81", "82", "83", "84"], "the live service's rows were replaced");
  assert.equal((await splHistoryStore.get(live.key))!.planTitle, "Local", "the live service's record was replaced");
});

test("merge: an open service whose file cannot be merged does not refuse the rest of the archive", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const other = "st1:pOther-columns:t1";
  const zip = await archiveTakenMidService(live, other, recorded());
  // The archive's spl.csv of the live service has other columns than this box's.
  const files = unzipSync(zip);
  const name = `archive/${serviceDirName(live.key, live.date)}/spl.csv`;
  assert.ok(files[name], "the archive holds no spl.csv for the live service");
  files[name] = strToU8("at,itemId,item,laeq\n2026-01-01T00:00:00.000Z,i1,Song,70\n");
  const before = await snapshot(live.key, live.date);

  const out = await importAs(zipSync(files), "merge");

  assert.deepEqual(leftOut(out), [`${live.key} recording`]);
  assert.deepEqual(out.merged, [other]);
  assert.deepEqual(await snapshot(live.key, live.date), before);
});

test("inspect lists the services an import would leave out, with why", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const zip = await archiveTakenMidService(live, "st1:pOther-inspect:t1", recorded());

  const res = await callRoute(archiveRoutes, "/api/archive/inspect", { method: "POST", raw: zip });
  assert.equal(res.status, 200, res.body);
  const plan = res.json as { differingServices: { serviceKey: string }[]; openServices: { serviceKey: string; reason: string }[] };
  assert.deepEqual(plan.openServices.map((s) => `${s.serviceKey} ${s.reason}`), [`${live.key} recording`]);
  assert.equal((plan.openServices[0] as unknown as { newBaptismSessions: number }).newBaptismSessions, 0);
  // Still listed as differing: under Keep mine it is skipped like any other.
  assert.ok(plan.differingServices.some((s) => s.serviceKey === live.key));
});
