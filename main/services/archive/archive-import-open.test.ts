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

// ── Every service the import would write something of is asked ──
//
// The archive's baptism sessions of an open service were added whenever the
// service was not one the import "wanted": under Keep mine a service that
// differs, and in every mode one whose records already match. The preview's
// openServices agrees with the result's leftOut, in each mode, for each way a
// service can come to be written.

/** A baptism session of `live`, which the archive holds and this box does not. */
const sessionOf = (live: { key: string; date: string }, id: string) =>
  ({ id, startedAt: `${live.date}T09:10:00.000Z`, finishedAt: `${live.date}T09:20:00.000Z`, people: [], title: null, serviceTypeId: null, planId: null, serviceKey: live.key }) as never;

/** The archive of the live service as it stands (records retitled "Archived"), with `sessions` in it that this box then drops. */
async function archiveLive(live: { key: string; date: string }, records: Rec[], sessions: string[] = []): Promise<Uint8Array> {
  await retitle(records, "Archived");
  spl(live.key, live.date, 80);
  people(live.key, live.date, 10);
  await sampleArchive.flush();
  for (const id of sessions) await baptismStore.addSession(sessionOf(live, id));
  const zip = await buildArchive();
  for (const id of sessions) await baptismStore.deleteSession(id);
  return zip;
}

type Shape = "differs" | "differs, with a session" | "identical, with a session" | "identical, missing a raw file" | "new";
const SHAPES: { shape: Shape; leftOutIn: ("skip" | "merge" | "replace")[] }[] = [
  { shape: "differs", leftOutIn: ["merge", "replace"] },
  { shape: "differs, with a session", leftOutIn: ["skip", "merge", "replace"] },
  { shape: "identical, with a session", leftOutIn: ["skip", "merge", "replace"] },
  { shape: "identical, missing a raw file", leftOutIn: ["skip", "merge", "replace"] },
  { shape: "new", leftOutIn: ["skip", "merge", "replace"] },
];

for (const { shape, leftOutIn } of SHAPES) {
  test(`an open service (${shape}) is left out under ${leftOutIn.join(", ")}, and the preview agrees in each mode`, async (t) => {
    captureConsole(t, "log", "warn", "error", "info");
    const live = await tick(nextPlan());
    release(t, live.key);
    const session = `b-shape-${n}`;
    const zip = await archiveLive(live, recorded(), shape.includes("session") ? [session] : []);
    if (shape.startsWith("differs")) await retitle(recorded(), "Local");
    if (shape === "identical, missing a raw file") await fsp.rm(path.join(serviceDirPath(live.key, live.date), "spl.csv"));
    if (shape === "new") for (const s of STORES) await s.delete(live.key);
    const before = await snapshot(live.key, live.date);

    const inspected = await callRoute(archiveRoutes, "/api/archive/inspect", { method: "POST", raw: zip });
    assert.equal(inspected.status, 200, inspected.body);
    const plan = inspected.json as { openServices: { serviceKey: string; reason: string; inEveryMode: boolean }[] };
    for (const mode of ["skip", "merge", "replace"] as const) {
      const out = await importAs(zip, mode);
      // The preview, filtered as the panel filters it for this choice.
      const previewed = plan.openServices.filter((o) => o.inEveryMode || mode !== "skip").map((o) => `${o.serviceKey} ${o.reason}`);
      const expected = leftOutIn.includes(mode) ? [`${live.key} recording`] : [];
      assert.deepEqual(leftOut(out), expected, `${mode}: the import`);
      assert.deepEqual(previewed, expected, `${mode}: the preview`);
      assert.ok(!(await baptismStore.listSessions()).some((x) => x.id === session), `the live service's baptism session was imported under ${mode}`);
      assert.equal((out as unknown as { baptismSessionsAdded: number }).baptismSessionsAdded, 0, mode);
      assert.deepEqual(await snapshot(live.key, live.date), before, `${mode}: the live service's raw files or records changed`);
      if (expected.length > 0) {
        assert.equal((out.leftOut[0] as unknown as { newBaptismSessions: number }).newBaptismSessions, shape.includes("session") ? 1 : 0);
        for (const list of [out.added, out.merged, out.replaced, out.skipped]) assert.ok(!list.includes(live.key), `${mode}: ${JSON.stringify(out)}`);
      } else {
        assert.ok(out.skipped.includes(live.key), `${mode}: ${JSON.stringify(out)}`);
      }
    }
  });
}

test("the baptism sessions of a service that is not open are added in every mode, and one with no service as always", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  const records = recorded();
  for (const r of RECORDERS) r.forget(live.key);
  release(t, live.key);
  const keyless = { ...(sessionOf(live, "b-keyless") as object), serviceKey: null, startedAt: `${live.date}T09:30:00.000Z` };
  await baptismStore.addSession(keyless as never);
  const zip = await archiveLive(live, records, ["b-closed"]);
  await baptismStore.deleteSession("b-keyless");
  await retitle(records, "Local");

  for (const mode of ["skip", "merge", "replace"] as const) {
    const out = await importAs(zip, mode);
    assert.deepEqual(leftOut(out), [], mode);
    assert.equal((out as unknown as { baptismSessionsAdded: number }).baptismSessionsAdded, 2, mode);
    const ids = (await baptismStore.listSessions()).map((x) => x.id);
    assert.ok(ids.includes("b-closed") && ids.includes("b-keyless"), `${mode}: ${ids.join()}`);
    await baptismStore.deleteSession("b-closed");
    await baptismStore.deleteSession("b-keyless");
    await retitle(records, "Local");
  }
});

test("a baptism session of an open service the archive's manifest does not list is left out, named from the session", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  // No record of it in the stores, so the manifest does not list it: only its session is in the archive.
  for (const s of STORES) await s.delete(live.key);
  await baptismStore.addSession(sessionOf(live, "b-unlisted"));
  const zip = await buildArchive();
  await baptismStore.deleteSession("b-unlisted");
  const manifest = JSON.parse(new TextDecoder().decode(unzipSync(zip)["manifest.json"]!)) as { services: { serviceKey: string }[] };
  assert.ok(!manifest.services.some((s) => s.serviceKey === live.key), "the manifest lists the service");

  const inspected = await callRoute(archiveRoutes, "/api/archive/inspect", { method: "POST", raw: zip });
  const plan = inspected.json as { openServices: { serviceKey: string; reason: string; inEveryMode: boolean; newBaptismSessions: number }[] };
  assert.deepEqual(
    plan.openServices.map((o) => `${o.serviceKey} ${o.reason} ${o.inEveryMode} ${o.newBaptismSessions}`),
    [`${live.key} recording true 1`],
  );
  for (const mode of ["skip", "merge", "replace"] as const) {
    const out = await importAs(zip, mode);
    assert.deepEqual(leftOut(out), [`${live.key} recording`], mode);
    // The session's start, in the app's zone, and its title (none).
    assert.equal(out.leftOut[0]!.serviceDate, live.date);
    assert.equal(out.leftOut[0]!.label, null);
    assert.ok(!(await baptismStore.listSessions()).some((x) => x.id === "b-unlisted"), `the session was imported under ${mode}`);
  }
  assert.ok(lines.some((l) => l.startsWith(`[archive] import: left out ${live.key} (${live.date}): it is recording right now`)), lines.join("\n"));
});

// ── The last check before a service's first record, with no raw folder ──

test("a service with no raw files in the archive that goes live before its first record is left out", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const planId = nextPlan();
  const live = await tick(planId);
  const records = recorded();
  for (const r of RECORDERS) r.forget(live.key);
  release(t, live.key);
  const other = "st1:pOther-norawdir:t1";
  const full = unzipSync(await archiveTakenMidService(live, other, records));
  // The archive holds the live service's records and no raw folder for it.
  const dir = serviceDirName(live.key, live.date);
  for (const name of Object.keys(full)) if (name.startsWith(`archive/${dir}/`)) delete full[name];
  const manifest = JSON.parse(new TextDecoder().decode(full["manifest.json"]!)) as { services: { serviceKey: string; dir: string | null }[] };
  for (const s of manifest.services) if (s.serviceKey === live.key) s.dir = null;
  full["manifest.json"] = strToU8(JSON.stringify(manifest));
  const zip = zipSync(full);

  // The other service sorts first. While its files are written, the live one starts.
  const otherDir = serviceDirPath(other, OTHER_DATE);
  const realRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to).startsWith(otherDir + path.sep)) {
      fired = true;
      await tick(planId);
      assert.equal(splRecorder.getOpenRecord()?.serviceKey, live.key, "the tick did not open the service");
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
  for (const s of STORES) assert.equal((await s.get(live.key))?.planTitle, "Local", "the live service's record was replaced");
});

// ── The last check before the sessions are added ──

test("a service that goes live after its other parts were planned, before the sessions are added, keeps its session out", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  // Not open when the import plans: identical here and in the archive, with
  // a session the archive has and this box does not.
  const planId = nextPlan();
  const live = await tick(planId);
  const records = recorded();
  for (const r of RECORDERS) r.forget(live.key);
  release(t, live.key);
  const other = "st1:pOther-late-session:t1";
  await retitle(records, "Archived");
  await splHistoryStore.upsert(closedSpl(other, OTHER_DATE, "Archived") as never);
  spl(live.key, live.date, 80);
  spl(other, OTHER_DATE, 60);
  await sampleArchive.flush();
  await baptismStore.addSession(sessionOf(live, "b-late"));
  const zip = await buildArchive();
  await baptismStore.deleteSession("b-late");
  // Only the other service differs, so Replace mine writes it, and only it.
  await splHistoryStore.upsert(closedSpl(other, OTHER_DATE, "Local") as never);

  // While the other service's files are written, the live one starts.
  const otherDir = serviceDirPath(other, OTHER_DATE);
  const realRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to).startsWith(otherDir + path.sep)) {
      fired = true;
      await tick(planId);
      assert.equal(splRecorder.getOpenRecord()?.serviceKey, live.key, "the tick did not open the service");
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
  assert.equal((out.leftOut[0] as unknown as { newBaptismSessions: number }).newBaptismSessions, 1);
  assert.deepEqual(out.replaced, [other]);
  assert.ok(!(await baptismStore.listSessions()).some((x) => x.id === "b-late"), "the live service's session was added");

  // Once it has closed, importing again brings the session in.
  for (const r of RECORDERS) r.forget(live.key);
  const again = await importAs(zip, "replace");
  assert.deepEqual(leftOut(again), []);
  assert.ok((await baptismStore.listSessions()).some((x) => x.id === "b-late"), "the session did not come in once the service closed");
  await baptismStore.deleteSession("b-late");
});

// ── What inspect counts as missing a file ──

test("an open identical service missing a raw file is counted as left out, not as missing a file", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const zip = await archiveLive(live, recorded());
  await fsp.rm(path.join(serviceDirPath(live.key, live.date), "spl.csv"));
  type Plan = { identicalMissingFiles: number; openServices: { serviceKey: string; inEveryMode: boolean }[] };
  const inspect = async () => (await callRoute(archiveRoutes, "/api/archive/inspect", { method: "POST", raw: zip })).json as Plan;

  const open = await inspect();
  assert.deepEqual(open.openServices.map((o) => `${o.serviceKey} ${o.inEveryMode}`), [`${live.key} true`]);
  for (const r of RECORDERS) r.forget(live.key);
  const closed = await inspect();
  assert.deepEqual(closed.openServices, []);
  // Exactly this service moves from left out to missing a file once it closes.
  assert.equal(closed.identicalMissingFiles, open.identicalMissingFiles + 1);
});

// ── An archive whose only news is baptism sessions ──

test("an import whose only news is baptism sessions adds them in every mode, and leaves out an open service's", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const closedKey = "st1:pSessionsOnly:t1";
  await splHistoryStore.upsert(closedSpl(closedKey, OTHER_DATE, "Closed") as never);
  const closed = { key: closedKey, date: OTHER_DATE };
  await baptismStore.addSession(sessionOf(closed, "b-only-closed"));
  const zip = await archiveLive(live, recorded(), ["b-only-open"]);
  await baptismStore.deleteSession("b-only-closed");

  for (const mode of ["skip", "merge", "replace"] as const) {
    const out = await importAs(zip, mode);
    assert.deepEqual(leftOut(out), [`${live.key} recording`], mode);
    assert.equal((out.leftOut[0] as unknown as { newBaptismSessions: number }).newBaptismSessions, 1, mode);
    assert.equal((out as unknown as { baptismSessionsAdded: number }).baptismSessionsAdded, 1, mode);
    assert.deepEqual([out.added, out.merged, out.replaced], [[], [], []], mode);
    const ids = (await baptismStore.listSessions()).map((x) => x.id);
    assert.ok(ids.includes("b-only-closed") && !ids.includes("b-only-open"), `${mode}: ${ids.join()}`);
    await baptismStore.deleteSession("b-only-closed");
  }
});

test("an import that adds baptism sessions says so on one [archive] line, with those it left out", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const closedKey = "st1:pSessionsLog:t1";
  await splHistoryStore.upsert(closedSpl(closedKey, OTHER_DATE, "Closed") as never);
  const closed = { key: closedKey, date: OTHER_DATE };
  await baptismStore.addSession(sessionOf(closed, "b-log-1"));
  await baptismStore.addSession({ ...(sessionOf(closed, "b-log-2") as object), startedAt: `${OTHER_DATE}T09:40:00.000Z` } as never);
  const zip = await archiveLive(live, recorded(), ["b-log-open"]);
  await baptismStore.deleteSession("b-log-1");
  await baptismStore.deleteSession("b-log-2");
  const sessionLines = () => lines.filter((l) => l.includes("baptism session(s)"));

  await importAs(zip);
  assert.deepEqual(sessionLines(), [
    "[archive] import: added 2 baptism session(s) of 1 service(s); left out 1 of services whose recording is open (each named above).",
  ]);
  // Nothing new the second time: no line.
  lines.length = 0;
  await importAs(zip);
  assert.deepEqual(sessionLines(), []);
  await baptismStore.deleteSession("b-log-1");
  await baptismStore.deleteSession("b-log-2");
});

test("the sessions line counts only the sessions added, and does not call a session with no service a service", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error", "info");
  const a = { key: "st1:pLogA:t1", date: "2026-10-05" };
  const b = { key: "st1:pLogB:t1", date: "2026-10-06" };
  const other = "st1:pLogOther:t1";
  await splHistoryStore.upsert(closedSpl(a.key, a.date, "A") as never);
  await splHistoryStore.upsert(closedSpl(b.key, b.date, "B") as never);
  await splHistoryStore.upsert(closedSpl(other, OTHER_DATE, "Archived") as never);
  spl(other, OTHER_DATE, 60);
  await sampleArchive.flush();
  const keyless = { ...(sessionOf(a, "b-cnt-keyless") as object), serviceKey: null, startedAt: `${a.date}T09:50:00.000Z` };
  const sessions = [sessionOf(a, "b-cnt-a"), sessionOf(b, "b-cnt-b"), keyless as never];
  for (const x of sessions) await baptismStore.addSession(x);
  const zip = await buildArchive();
  for (const x of sessions) await baptismStore.deleteSession((x as unknown as { id: string }).id);
  await splHistoryStore.upsert(closedSpl(other, OTHER_DATE, "Local") as never);

  // While the other service's file is written, B's session is recorded here:
  // planned as fresh, it is already here by the time the sessions are added.
  const otherDir = serviceDirPath(other, OTHER_DATE);
  const realRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to).startsWith(otherDir + path.sep)) {
      fired = true;
      await baptismStore.addSession(sessionOf(b, "b-cnt-b"));
    }
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  try {
    await importAs(zip, "replace");
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
  assert.ok(fired, "the hook never fired");
  assert.deepEqual(
    lines.filter((l) => l.includes("baptism session(s)")),
    ["[archive] import: added 2 baptism session(s): 1 of 1 service(s), 1 with no service."],
  );
  for (const id of ["b-cnt-a", "b-cnt-b", "b-cnt-keyless"]) await baptismStore.deleteSession(id);
});

// ── A taper that ends between the two reads ──

test("a taper that ends between the check and the read of its times is imported as a closed service, not a failed import", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const zip = await archiveTakenMidService(live, "st1:pOther-taper-ends:t1", recorded());
  (attendanceRecorder as unknown as { finalizeRecord(): void }).finalizeRecord();
  quiet();
  for (const r of [splRecorder, serviceTimelineRecorder] as unknown as Recorder[]) r.forget(live.key);
  assert.ok(attendanceRecorder.taper(), "no taper");
  // recordingOpen's read (through isSampling) sees the taper; the import's
  // own read of its times comes a millisecond late and finds it over, as
  // does every read after that.
  const real = attendanceRecorder.taper.bind(attendanceRecorder);
  let over = false;
  let directReads = 0;
  t.mock.method(attendanceRecorder, "taper", () => {
    if (!over && new Error().stack!.includes("isSampling")) return real();
    over = true;
    directReads++;
    return null;
  });

  const out = await importAs(zip, "replace");

  assert.ok(directReads > 0, "the import never read the taper's times");
  assert.deepEqual(leftOut(out), []);
  assert.ok(out.replaced.includes(live.key), JSON.stringify(out));
});

test("an attendance record sampled with no end is left out as recording, not a failed import", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const live = await tick(nextPlan());
  release(t, live.key);
  const zip = await archiveTakenMidService(live, "st1:pOther-no-end:t1", recorded());
  for (const r of [splRecorder, serviceTimelineRecorder] as unknown as Recorder[]) r.forget(live.key);
  // An end that is there and empty: no open record, and still sampled.
  (attendanceRecorder as unknown as { current: { endedAt: string } }).current.endedAt = "";
  assert.equal(attendanceRecorder.getOpenRecord(), null);
  assert.ok(attendanceRecorder.isSampling());
  const before = await snapshot(live.key, live.date);

  const out = await importAs(zip, "replace");

  assert.deepEqual(leftOut(out), [`${live.key} recording`]);
  assert.deepEqual(await snapshot(live.key, live.date), before);
});
