// A History edit of a service whose record is still open, when no live item
// has come from Planning Center within the gap (an outage longer than ten
// minutes), went through: "live" meant open AND ticked lately. The edit forgot
// the open record, and when Planning Center came back the recorder wrote it
// again. Merged away, the service reappeared and its raw rows ended up across
// two folders; any other edit was written over by the recorder's next save.
//
// Every edit path is refused while a recorder holds the record open, with a
// sentence that says why and how it clears, chosen from what the server knows:
// Planning Center switched off, no plan followed, Planning Center not answering,
// or none of those (a stuck poller or recorder). None of the first three offers
// a restart: after one History allows the edit, and a service still running in
// Planning Center then records as a new recording under its own key, which a
// test below pins. A service ticking now keeps its own refusal, unchanged.
//
// Driven through the real routes, with the real recorders opened and closed by
// live ticks, on a clock the test moves. Each recorder's debounced save is
// cancelled after a tick and the test saves what that save would have, so no
// timer writes between two snapshots it compares. A restart is the recorders
// letting go of every key, as a fresh process starts: they are module
// singletons, so a new instance cannot be put behind the routes.

import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";

import { recordConsole } from "./fixtures/console-record.js";
import { feedLiveTick, loadLiveConsumers, makeLive } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DATA = tempDataDir("history-edit-open-", { home: true });

const { historyRoutes } = await import("./routes/history-routes.js");
const { statusRoutes } = await import("./routes/status-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { replyMessage, replyStatus } = await import("./reply-error.js");
const { ServiceIsLiveError, STILL_RECORDING, recordingOpen } = await import("./history-edit.js");
const { sensourceService } = await import("./sensource-service.js");
const { sampleArchive, holdLimits } = await import("./archive/sample-archive.js");
const { readArchiveRows } = await import("./archive/archive-rows.js");
const { serviceDirPath } = await import("./archive/archive-paths.js");
const { canonicalJson } = await import("./canonical-json.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { attendanceStore } = await import("./attendance-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { baptismStore } = await import("./baptism-store.js");
const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { setPcoAccount } = await import("./fixtures/pco-request.js");
const { splRecorder } = await import("./spl-recorder.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { baptismTimerService } = await import("./baptism-timer-service.js");
await loadLiveConsumers();

type Rec = { serviceKey: string; serviceDate: string; serviceTimeId: string | null; endedAt: string | null };
type Recorder = { getOpenRecord(): Rec | null; forget(key: string): boolean; cancelPersist(): void };
const RECORDERS = [splRecorder, attendanceRecorder, serviceTimelineRecorder] as unknown as Recorder[];
const STORES = [splHistoryStore, attendanceStore, serviceTimelineStore] as unknown as {
  get(k: string): Promise<Rec | null>;
  upsert(r: Rec): Promise<void>;
}[];

const MIN = 60_000;
let clock = Date.UTC(2026, 8, 20, 15);

/** Fake Date for one case, six hours after the last, so no case resumes another's service. */
function useClock(t: TestContext): void {
  clock += 6 * 60 * MIN;
  t.mock.timers.enable({ apis: ["Date"], now: clock });
}
function advance(t: TestContext, ms: number): void {
  clock += ms;
  t.mock.timers.setTime(clock);
}

/** What the controller knows about the feed the recorders tick from, for one case. */
type Feed = keyof typeof STILL_RECORDING;
function setFeed(t: TestContext, feed: Feed): void {
  const c = stageController as unknown as { state: Record<string, unknown>; liveStale: boolean };
  const was = { account: setPcoAccount(pcoHttp, feed === "pco-off" ? null : "app", feed === "pco-off" ? null : "secret"), state: c.state, stale: c.liveStale };
  c.state = { ...c.state, serviceTypeId: "st1", planId: feed === "no-plan" ? null : "p1" };
  c.liveStale = feed === "pco-unreachable";
  t.after(() => {
    setPcoAccount(pcoHttp, ...was.account);
    c.state = was.state;
    c.liveStale = was.stale;
  });
}

let n = 0;

/** A tick with item `i1` live on `planId`. */
async function tick(planId: string): Promise<void> {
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
      lengthSec: 300,
      liveStartAt: now,
      serverNow: now,
      currentItemTitle: "Song",
      serviceTimeId: "t1",
      serviceTimeStartsAt: now,
    }),
  );
  for (const r of RECORDERS) r.cancelPersist();
}

/** Planning Center left the service: each recorder closes and saves its record. */
async function stoppedTick(): Promise<void> {
  await feedLiveTick(makeLive({ mode: "none", serverNow: new Date().toISOString() }));
  for (const r of RECORDERS) r.cancelPersist();
}

interface Scene {
  live: string;
  other: string;
  date: string;
}

/**
 * A service recording (`live`, open in every recorder, its records saved as
 * the debounced save would, raw rows and a baptism.csv written), and a closed
 * service the same day (`other`) to merge with.
 */
async function scene(t: TestContext, feed: Feed = "pco-unreachable"): Promise<Scene> {
  setFeed(t, feed);
  const plan = `pOpen${++n}`;
  await tick(plan);
  const open = RECORDERS.map((r) => structuredClone(r.getOpenRecord()));
  assert.ok(open.every(Boolean), "the tick opened no record");
  const { serviceKey: live, serviceDate: date } = open[0]!;
  const other = `st1:${plan}:t2`;
  for (const [i, r] of open.entries()) {
    await STORES[i]!.upsert(r!);
    await STORES[i]!.upsert({ ...r!, serviceKey: other, serviceTimeId: "t2", endedAt: new Date(Date.now() - 30 * MIN).toISOString() });
  }
  for (const v of [80, 81]) sampleArchive.recordSpl({ serviceKey: live, serviceDate: date }, "i1", "Song", { dbA: v });
  sampleArchive.recordSpl({ serviceKey: other, serviceDate: date }, "i1", "Song", { dbA: 60 });
  // A baptism session pressed and reset during the service: baptism.csv has rows.
  baptismTimerService.start();
  baptismTimerService.reset();
  await sampleArchive.flush();
  t.after(() => {
    for (const r of RECORDERS) for (const k of [live, other]) r.forget(k);
    baptismTimerService.reset();
  });
  return { live, other, date };
}

/** Every raw file under the archive and every record of both services, as text. */
async function snapshot(s: Scene): Promise<string> {
  await sampleArchive.flush();
  const files: Record<string, string> = {};
  const root = path.join(DATA, "archive");
  for (const dir of (await fsp.readdir(root)).sort()) {
    for (const f of (await fsp.readdir(path.join(root, dir))).sort()) {
      files[`${dir}/${f}`] = await fsp.readFile(path.join(root, dir, f), "utf8");
    }
  }
  const records = await Promise.all([s.live, s.other].flatMap((k) => STORES.map((store) => store.get(k))));
  return canonicalJson({ files, records, sessions: await baptismStore.listSessions() });
}

interface Answer {
  status: number;
  error: string | null;
  code: string | null;
}

/** One request, answered as the dispatcher answers a throw that declares its status (remote-server.ts). */
async function send(route: typeof historyRoutes, url: string, opts: Parameters<typeof callRoute>[2]): Promise<Answer> {
  try {
    const res = await callRoute(route, url, opts);
    const body = res.json as { error?: string; code?: string } | null;
    return { status: res.status ?? 0, error: body?.error ?? null, code: body?.code ?? null };
  } catch (err) {
    if (typeof (err as { status?: unknown }).status !== "number") throw err;
    return { status: replyStatus(err), error: replyMessage(err), code: (err as { code?: string }).code ?? null };
  }
}

/** Every route that changes a service's records or raw files, and the action each names. */
const PATHS: { name: string; action: string; call(s: Scene): Promise<Answer> }[] = [
  { name: "delete (attendance route)", action: "deleted", call: (s) => send(historyRoutes, `/api/attendance/history/${encodeURIComponent(s.live)}`, { method: "DELETE" }) },
  { name: "delete (timeline route)", action: "deleted", call: (s) => send(historyRoutes, `/api/service-timeline/${encodeURIComponent(s.live)}`, { method: "DELETE" }) },
  { name: "delete (sound-level route)", action: "deleted", call: (s) => send(statusRoutes, `/api/spl/history/${encodeURIComponent(s.live)}`, { method: "DELETE" }) },
  {
    name: "window",
    action: "re-windowed",
    call: (s) => send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, startedAt: new Date(Date.now() - 60 * MIN).toISOString() } }),
  },
  { name: "recalc", action: "recalculated", call: (s) => send(historyRoutes, "/api/history/recalc", { method: "POST", body: { serviceKey: s.live } }) },
  { name: "rebuild from raw", action: "rebuilt", call: (s) => send(historyRoutes, "/api/history/rebuild", { method: "POST", body: { serviceKey: s.live } }) },
  {
    name: "item counted",
    action: "edited",
    call: (s) => send(historyRoutes, "/api/history/item-counted", { method: "POST", body: { serviceKey: s.live, itemId: "i1", counted: false } }),
  },
  {
    name: "item times",
    action: "edited",
    call: async (s) => {
      const tl = (await serviceTimelineStore.get(s.live))!;
      const run = tl.items[0]!;
      return send(historyRoutes, "/api/history/item-times", {
        method: "POST",
        body: { serviceKey: s.live, itemId: run.itemId, sequence: run.sequence, startedAt: run.startedAt },
      });
    },
  },
  { name: "baptism-only rebuild", action: "rebuilt", call: (s) => send(historyRoutes, "/api/baptism/rebuild", { method: "POST", body: { serviceKey: s.live } }) },
  { name: "merge, as the source", action: "merged", call: (s) => send(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: s.live, targetKey: s.other } }) },
  { name: "merge, as the target", action: "merged", call: (s) => send(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: s.other, targetKey: s.live } }) },
];

test("open, with no tick in 11 minutes: every edit path is refused, says why, logs once, and changes nothing", async (t) => {
  useClock(t);
  const said = recordConsole(t);
  const s = await scene(t);
  advance(t, 11 * MIN);
  const before = await snapshot(s);

  for (const p of PATHS) {
    const a = await p.call(s);
    assert.deepEqual(a, { status: 409, error: STILL_RECORDING["pco-unreachable"], code: "recording-open" }, p.name);
  }

  assert.equal(await snapshot(s), before, "a refused edit changed a record or a raw file");
  const refusals = said.text("log", "warn", "error", "info").filter((l) => l.startsWith(`[history] ${s.live}: refused to be `));
  assert.equal(refusals.length, PATHS.length, refusals.join("\n"));
  assert.ok(refusals.every((l) => l.endsWith("its record is still open and no live item has come from Planning Center in 10 minutes (pco-unreachable)")), refusals[0]);
});

test("ticking now: every edit path keeps its own refusal, unchanged", async (t) => {
  useClock(t);
  recordConsole(t);
  const s = await scene(t);
  advance(t, 9 * MIN);
  const before = await snapshot(s);

  for (const p of PATHS) {
    const a = await p.call(s);
    assert.deepEqual(a, { status: 409, error: new ServiceIsLiveError(p.action).message, code: "live" }, p.name);
  }
  assert.equal(await snapshot(s), before);
});

// The sentence is chosen from what the server knows about the feed the recorders
// tick from, and says how it clears. Verbatim, so a reworded or merged state shows.
const SAID: { feed: Feed; text: string }[] = [
  {
    feed: "pco-off",
    text: "This service is still being recorded, but Planning Center is switched off, so nothing can end the recording. It can be edited once Planning Center is switched back on.",
  },
  {
    feed: "no-plan",
    text: "This service is still being recorded, but no plan is selected, so nothing can tell it has ended. It can be edited once a plan is selected.",
  },
  {
    feed: "pco-unreachable",
    text: "This service is still being recorded and Planning Center is not answering. It can be edited once Planning Center is back.",
  },
  {
    feed: "no-update",
    text: "This service is still being recorded but has had no update in over ten minutes. It can be edited after a restart.",
  },
];
for (const { feed, text } of SAID) {
  test(`open with no tick, ${feed}: every edit path says so, verbatim, and the log names the state`, async (t) => {
    useClock(t);
    const said = recordConsole(t);
    const s = await scene(t, feed);
    advance(t, 11 * MIN);
    for (const p of PATHS) {
      assert.deepEqual(await p.call(s), { status: 409, error: text, code: "recording-open" }, `${feed}: ${p.name}`);
    }
    const refusals = said.text("log", "warn", "error", "info").filter((l) => l.startsWith(`[history] ${s.live}: refused to be `));
    assert.equal(refusals.length, PATHS.length);
    assert.ok(refusals.every((l) => l.endsWith(`(${feed})`)), refusals[0]);
  });
}

for (const p of PATHS) {
  test(`${p.name}: goes through once a tick closes the record`, async (t) => {
    useClock(t);
    recordConsole(t);
    const s = await scene(t);
    advance(t, 11 * MIN);
    assert.equal((await p.call(s)).error, STILL_RECORDING["pco-unreachable"]);
    await stoppedTick();
    const a = await p.call(s);
    assert.equal(a.status, 200, `${a.status} ${a.error}`);
  });

  test(`${p.name}: goes through after a restart`, async (t) => {
    useClock(t);
    recordConsole(t);
    const s = await scene(t);
    advance(t, 11 * MIN);
    assert.equal((await p.call(s)).error, STILL_RECORDING["pco-unreachable"]);
    // A fresh process: no recorder holds the record, which is still open on disk.
    for (const r of RECORDERS) r.forget(s.live);
    assert.equal((await serviceTimelineStore.get(s.live))?.endedAt, null);
    const a = await p.call(s);
    assert.equal(a.status, 200, `${a.status} ${a.error}`);
  });
}

test("a live service merged away during a Planning Center outage is refused, so it is not split when Planning Center returns", async (t) => {
  useClock(t);
  recordConsole(t);
  const s = await scene(t);
  advance(t, 11 * MIN);

  const merge = await send(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: s.live, targetKey: s.other } });

  // Planning Center comes back on the same service and a reading is written.
  await tick(`pOpen${n}`);
  sampleArchive.recordSpl({ serviceKey: s.live, serviceDate: s.date }, "i1", "Song", { dbA: 82 });
  await sampleArchive.flush();
  const dbA = async (k: string) => ((await readArchiveRows(serviceDirPath(k, s.date), "spl")) ?? []).map((r) => r.dbA);
  // One service's readings in one folder: merged, the first two went to the
  // other service's folder and the third to a source the recorder re-created.
  assert.deepEqual({ live: await dbA(s.live), other: await dbA(s.other) }, { live: ["80", "81", "82"], other: ["60"] });
  assert.equal(serviceTimelineRecorder.getOpenRecord()?.serviceKey, s.live);
  for (const k of [s.live, s.other]) assert.ok(await serviceTimelineStore.get(k), `${k} has no timeline record`);
  assert.equal(merge.error, STILL_RECORDING["pco-unreachable"]);
});

// assertEditable's awaits are a window: a service that was closed when the edit
// began can reopen (a tick, then ten minutes of silence) before the edit forgets
// its records. forgetAll re-checks, with no await before the forget, so every edit
// is refused there; a recorder that kept the open record would write it over the edit.
for (const p of PATHS.filter((x) => x.name !== "baptism-only rebuild")) {
  test(`${p.name}: a record that opens during the edit's own awaits is refused at the point of no return`, async (t) => {
    useClock(t);
    recordConsole(t);
    // The test's ten silent minutes pass inside the merge's checks: without this the
    // merge's start deadline (8 s of the mocked clock) answers before the refusal does.
    const limits = { ...holdLimits };
    holdLimits.mergeStartMs = 60 * MIN;
    t.after(() => Object.assign(holdLimits, limits));
    const s = await scene(t);
    await stoppedTick(); // closed and saved: editable when the edit starts
    const realAssert = splHistoryStore.assertReadable.bind(splHistoryStore);
    let fired = false;
    t.mock.method(splHistoryStore, "assertReadable", async (k: string) => {
      if (!fired) {
        fired = true;
        await tick(`pOpen${n}`); // the service comes back, then goes quiet
        advance(t, 11 * MIN);
      }
      return realAssert(k);
    });

    const a = await p.call(s);
    assert.ok(fired, "setup: the awaits the record opens in never ran");
    assert.deepEqual(a, { status: 409, error: STILL_RECORDING["pco-unreachable"], code: "recording-open" }, p.name);
    assert.equal(recordingOpen(s.live), "recording", "the edit let go of the open record");
  });
}

// What a restart does today, pinned so it is documented and not hidden. After a
// restart nothing is held in memory, so History allows the edit, even a merge
// that removes the service; if Planning Center is still running that service,
// its next tick starts a new recording under the merged-away key, and the
// service is split again. The refusal is not built to prevent it.
test("after a restart, a merge of a service still running in Planning Center is allowed, and it then records as a new recording under its own key", async (t) => {
  useClock(t);
  recordConsole(t);
  const s = await scene(t);
  advance(t, 11 * MIN);
  assert.equal((await send(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: s.live, targetKey: s.other } })).error, STILL_RECORDING["pco-unreachable"]);

  // A fresh process: nothing is held in memory, and the record is still open on disk.
  for (const r of RECORDERS) r.forget(s.live);
  const merge = await send(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey: s.live, targetKey: s.other } });
  assert.equal(merge.status, 200, `${merge.status} ${merge.error}`);
  assert.equal(await serviceTimelineStore.get(s.live), null, "the merge left the source's record");

  // Planning Center answers, still on that service.
  await tick(`pOpen${n}`);
  sampleArchive.recordSpl({ serviceKey: s.live, serviceDate: s.date }, "i1", "Song", { dbA: 82 });
  await sampleArchive.flush();
  const dbA = async (k: string) => ((await readArchiveRows(serviceDirPath(k, s.date), "spl")) ?? []).map((r) => r.dbA);
  assert.deepEqual({ live: await dbA(s.live), other: await dbA(s.other) }, { live: ["82"], other: ["60", "80", "81"] });
  assert.equal(serviceTimelineRecorder.getOpenRecord()?.serviceKey, s.live, "a new recording did not start under the merged-away key");
});

// The taper is not refused, and an edit does not end it. The edit's forget()
// drops the attendance recorder's copy, so the recorder's stale copy can never
// save over the edit; once the edit has written, the recorder takes the edited
// record back and keeps sampling it until the taper's end. Driven through the
// real routes and the real recorder, on a clock the test moves; the recorder's
// debounced save is stood in for by saveTaper, as an edit made seconds after
// the last save would find it.

/** What the people counter reads in the taper tests. */
const COUNTS = { attendance: 300, occupancy: 250 };

/** A service that has ended and is two samples into its (60 minute) taper. Call useClock first. */
async function taperScene(t: TestContext) {
  const said = recordConsole(t);
  t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: COUNTS }));
  const s = await scene(t);
  await tick(`pOpen${n}`); // a sample, so the record covered a service
  advance(t, MIN);
  await stoppedTick(); // the close
  const endedAt = clock;
  for (let i = 0; i < 2; i++) {
    advance(t, MIN);
    await stoppedTick(); // a taper sample
  }
  assert.equal(recordingOpen(s.live), "taper");
  await saveTaper();
  return { s, said, endedAt };
}

/** The recorder's copy saved, as its debounced save does a few seconds after a sample. */
async function saveTaper(): Promise<void> {
  const held = attendanceRecorder.getCurrent();
  if (held) await attendanceStore.upsert(structuredClone(held));
}

/** The attendance record as it stands once the recorder's copy is saved. */
async function attendanceNow(key: string) {
  await saveTaper();
  return attendanceStore.get(key);
}

/** The taper samples a service's attendance record holds. */
const postSamples = (r: { samples: { phase?: string }[] } | null) => (r?.samples ?? []).filter((x) => x.phase === "post").length;

/** Tick the stopped feed at each offset from the service's end, one sample each while the taper runs. */
async function taperTicks(t: TestContext, endedAt: number, minutes: number[]): Promise<void> {
  for (const m of minutes) {
    clock = endedAt + m * MIN;
    t.mock.timers.setTime(clock);
    await stoppedTick();
  }
}

/** The edit kinds that re-save a service's records, each as an edit made now. */
const EDITS = PATHS.filter((p) => ["window", "recalc", "rebuild from raw", "item counted", "item times"].includes(p.name));

for (const edit of EDITS) {
  test(`${edit.name} in the attendance taper: sampling carries on into the edited record to the taper's end`, async (t) => {
    useClock(t);
    const { s, said, endedAt } = await taperScene(t);
    const before = postSamples(await attendanceStore.get(s.live));
    assert.equal(before, 2);

    const a = await edit.call(s);
    assert.equal(a.status, 200, `${a.status} ${a.error}`);
    // Five more samples inside the taper, one on its last instant, and none after it.
    await taperTicks(t, endedAt, [12, 22, 32, 42, 52, 60, 61, 90, 240]);
    assert.equal(postSamples(await attendanceNow(s.live)), 2 + 6, "the taper did not sample to its end");
    assert.equal((await attendanceStore.get(s.live))?.endedAt, new Date(endedAt).toISOString(), "the end moved");
    assert.equal(attendanceRecorder.getCurrent()?.serviceKey, s.live, "the recorder did not hold the edited record");

    const ours = said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]"));
    assert.deepEqual(ours, [`[attendance-recorder] ${s.live}: the taper carries on after a History edit, with 58 min left`]);
  });
}

test("an edit in the taper survives the next sample, and a later end does not extend the taper", async (t) => {
  useClock(t);
  const { s, endedAt } = await taperScene(t);
  const newEnd = new Date(endedAt + 90_000).toISOString(); // later than the close
  const a = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, endedAt: newEnd } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  const edited = await attendanceStore.get(s.live);
  assert.equal(edited?.endedAt, newEnd);

  await taperTicks(t, endedAt, [5]);
  const after = await attendanceNow(s.live);
  assert.equal(after?.endedAt, newEnd, "the sample wrote the recorder's older copy over the edit");
  assert.equal(after?.startedAt, edited?.startedAt);
  assert.equal(postSamples(after), postSamples(edited) + 1);

  // The taper still stops 60 minutes after the close it had when the edit began, not 60 after the new end.
  await taperTicks(t, endedAt, [60]);
  assert.equal(postSamples(await attendanceNow(s.live)), postSamples(edited) + 2, "the taper's last instant was not sampled");
  await taperTicks(t, endedAt, [61]);
  assert.equal(postSamples(await attendanceNow(s.live)), postSamples(edited) + 2, "the edit extended the taper");
});

test("an edit that moves the end earlier shortens the taper to the new end plus its window", async (t) => {
  useClock(t);
  const { s, endedAt } = await taperScene(t);
  const newEnd = new Date(endedAt - 30_000).toISOString();
  const a = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, endedAt: newEnd } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  await taperTicks(t, endedAt, [59]);
  const taken = postSamples(await attendanceNow(s.live));
  await taperTicks(t, endedAt, [60]); // 30 s past the new end's 60 minutes
  assert.equal(postSamples(await attendanceNow(s.live)), taken, "sampled past the edited end's taper");
});

test("a refused edit in the taper leaves the taper going", async (t) => {
  useClock(t);
  const { s, said, endedAt } = await taperScene(t);
  const a = await send(historyRoutes, "/api/history/item-counted", { method: "POST", body: { serviceKey: s.live, itemId: "no-such-item", counted: false } });
  assert.equal(a.status, 404, `${a.status} ${a.error}`);
  await taperTicks(t, endedAt, [10, 60, 61]);
  assert.equal(postSamples(await attendanceNow(s.live)), 2 + 2, "the refused edit ended the taper");
  assert.deepEqual(said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")), [`[attendance-recorder] ${s.live}: the taper carries on after a History edit, with 58 min left`]);
});

test("the next service's ramp after an adopted taper takes the recorder, and the edited record is left as it was", async (t) => {
  useClock(t);
  const { s, endedAt } = await taperScene(t);
  const edit = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, startedAt: new Date(endedAt - 120 * MIN).toISOString() } });
  assert.equal(edit.status, 200, `${edit.status} ${edit.error}`);
  await taperTicks(t, endedAt, [10]);
  const held = postSamples(await attendanceNow(s.live));

  // A later occurrence of the plan counts down inside the ramp window.
  const startsAt = new Date(endedAt + 30 * MIN).toISOString();
  clock = endedAt + 12 * MIN;
  t.mock.timers.setTime(clock);
  await feedLiveTick(makeLive({ mode: "preservice", serverNow: new Date(clock).toISOString(), serviceTimeId: "t3", serviceTimeStartsAt: startsAt, targetAt: startsAt, label: "Service starts" }));
  for (const r of RECORDERS) r.cancelPersist();
  const next = attendanceRecorder.getCurrent();
  t.after(() => attendanceRecorder.forget(`st1:${next?.serviceKey.split(":")[1]}:t3`));
  assert.notEqual(next?.serviceKey, s.live, "the ramp was sampled into the finished service");
  const stored = await attendanceStore.get(s.live);
  assert.equal(stored?.startedAt, new Date(endedAt - 120 * MIN).toISOString(), "the edit was lost");
  assert.equal(postSamples(stored), held);
});

test("two edits in a row in the taper both stick, and the taper samples between and after them", async (t) => {
  useClock(t);
  const { s, endedAt } = await taperScene(t);
  const first = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, startedAt: new Date(endedAt - 120 * MIN).toISOString() } });
  assert.equal(first.status, 200, `${first.status} ${first.error}`);
  await taperTicks(t, endedAt, [10]);
  await saveTaper();
  const second = await send(historyRoutes, "/api/history/recalc", { method: "POST", body: { serviceKey: s.live } });
  assert.equal(second.status, 200, `${second.status} ${second.error}`);
  await taperTicks(t, endedAt, [20, 61]);
  const after = await attendanceNow(s.live);
  assert.equal(after?.startedAt, new Date(endedAt - 120 * MIN).toISOString(), "the second edit's save lost the first");
  assert.equal(postSamples(after), 2 + 2);
});

test("a delete in the taper is not picked back up: nothing samples, and nothing is written", async (t) => {
  useClock(t);
  const { s, said, endedAt } = await taperScene(t);
  const a = await send(historyRoutes, `/api/attendance/history/${encodeURIComponent(s.live)}`, { method: "DELETE" });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  await taperTicks(t, endedAt, [10, 20]);
  assert.equal(attendanceRecorder.getCurrent(), null);
  assert.equal(await attendanceStore.get(s.live), null, "the taper wrote the deleted service back");
  assert.deepEqual(said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")), [`[attendance-recorder] ${s.live}: a History delete ended the taper with 58 min left`]);
});

for (const side of ["source", "target"] as const) {
  test(`a merge in the taper, with the service as the ${side}, is not picked back up`, async (t) => {
    useClock(t);
    const { s, said, endedAt } = await taperScene(t);
    const body = side === "source" ? { sourceKey: s.live, targetKey: s.other } : { sourceKey: s.other, targetKey: s.live };
    const a = await send(historyRoutes, "/api/history/merge", { method: "POST", body });
    assert.equal(a.status, 200, `${a.status} ${a.error}`);
    const merged = await attendanceStore.get(side === "source" ? s.other : s.live);
    await taperTicks(t, endedAt, [10, 20]);
    assert.equal(attendanceRecorder.getCurrent(), null, "the recorder took a merged record back");
    assert.equal(canonicalJson(await attendanceStore.get(side === "source" ? s.other : s.live)), canonicalJson(merged), "the taper sampled into the merged record");
    if (side === "source") assert.equal(await attendanceStore.get(s.live), null, "the merged-away service came back");
    assert.deepEqual(said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")), [`[attendance-recorder] ${s.live}: a History merge ended the taper with 58 min left`]);
  });
}

test("an edit after the taper has ended does not start sampling again", async (t) => {
  useClock(t);
  const { s, said, endedAt } = await taperScene(t);
  clock = endedAt + 2 * 60 * MIN;
  t.mock.timers.setTime(clock);
  assert.notEqual(recordingOpen(s.live), "taper");
  const a = await send(historyRoutes, "/api/history/recalc", { method: "POST", body: { serviceKey: s.live } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  await stoppedTick();
  assert.equal(attendanceRecorder.getCurrent(), null);
  assert.deepEqual(said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")), []);
});

test("an edit that finds the taper over by the time it has saved says so, and takes nothing back", async (t) => {
  useClock(t);
  const { s, said, endedAt } = await taperScene(t);
  // The edit's own write takes the clock past the taper's end.
  const upsert = attendanceStore.upsert.bind(attendanceStore);
  t.mock.method(attendanceStore, "upsert", async (r: Parameters<typeof upsert>[0]) => {
    await upsert(r);
    clock = endedAt + 61 * MIN;
    t.mock.timers.setTime(clock);
  });
  const a = await send(historyRoutes, "/api/history/recalc", { method: "POST", body: { serviceKey: s.live } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  assert.equal(attendanceRecorder.getCurrent(), null);
  assert.deepEqual(said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")), [`[attendance-recorder] ${s.live}: the taper was not picked back up after a History edit: it is over`]);
});

test("a record the recorder already holds is not replaced by an edited one", async (t) => {
  useClock(t);
  recordConsole(t);
  const s = await scene(t); // open in every recorder
  const held = attendanceRecorder.getCurrent();
  const stored = (await attendanceStore.get(s.live))!;
  const taperRecord = { ...structuredClone(stored), endedAt: new Date(Date.now() - MIN).toISOString() };
  assert.equal(attendanceRecorder.adoptEditedForTaper(taperRecord as never, new Date(Date.now() + MIN).toISOString()), "holding");
  assert.equal(attendanceRecorder.getCurrent(), held, "a live service's record was replaced");
});

/** The attendance store with its reads failing (or answering nothing) once the edit's own write has landed. */
function readBackFails(t: TestContext, how: "throws" | "gone"): void {
  const upsert = attendanceStore.upsert.bind(attendanceStore);
  let written = false;
  t.mock.method(attendanceStore, "upsert", async (r: Parameters<typeof upsert>[0]) => {
    await upsert(r);
    written = true;
  });
  const get = attendanceStore.get.bind(attendanceStore);
  t.mock.method(attendanceStore, "get", async (k: string) => {
    if (!written) return get(k);
    if (how === "throws") throw new Error("the disk went away");
    return null;
  });
}

test("an edit whose re-read of the record fails answers as saved, with a note, and logs the cause", async (t) => {
  useClock(t);
  const { s, said } = await taperScene(t);
  readBackFails(t, "throws");
  const startedAt = new Date(Date.now() - 120 * MIN).toISOString();
  const res = await callRoute(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, startedAt } });
  assert.equal(res.status, 200);
  const body = res.json as { ok?: boolean; taperNotResumed?: string };
  assert.equal(body.ok, true);
  assert.match(body.taperNotResumed ?? "", /The change was saved, but the record could not be read back/);
  t.mock.restoreAll();
  assert.equal((await attendanceStore.get(s.live))?.startedAt, startedAt, "the edit was not saved");
  assert.equal(attendanceRecorder.getCurrent(), null);
  assert.deepEqual(
    said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")),
    [`[attendance-recorder] ${s.live}: could not read the record back after a History edit, so its taper is not sampled any more: the disk went away`],
  );
});

test("a rebuild whose taper cannot be picked back up keeps its outcome and adds the note", async (t) => {
  useClock(t);
  const { s } = await taperScene(t);
  readBackFails(t, "throws");
  const res = await callRoute(historyRoutes, "/api/history/rebuild", { method: "POST", body: { serviceKey: s.live } });
  assert.equal(res.status, 200);
  const body = res.json as { attendance?: { rebuilt: boolean }; failed?: string[]; taperNotResumed?: string };
  assert.equal(body.attendance?.rebuilt, true, "the rebuild's outcome was lost");
  assert.deepEqual(body.failed, []);
  assert.match(body.taperNotResumed ?? "", /The change was saved/);
});

test("an edit that picks the taper back up adds no note to its reply", async (t) => {
  useClock(t);
  const { s } = await taperScene(t);
  const res = await callRoute(historyRoutes, "/api/history/recalc", { method: "POST", body: { serviceKey: s.live } });
  assert.deepEqual(res.json, { ok: true });
});

test("an edit whose record is gone when the taper is picked back up says so, and the edit stands", async (t) => {
  useClock(t);
  const { s, said } = await taperScene(t);
  readBackFails(t, "gone");
  const res = await callRoute(historyRoutes, "/api/history/recalc", { method: "POST", body: { serviceKey: s.live } });
  assert.equal(res.status, 200);
  assert.match((res.json as { taperNotResumed?: string }).taperNotResumed ?? "", /no attendance record was found/);
  assert.equal(attendanceRecorder.getCurrent(), null);
  assert.deepEqual(
    said.text("log", "warn", "error", "info").filter((l) => l.startsWith("[attendance-recorder]")),
    [`[attendance-recorder] ${s.live}: no attendance record to pick the taper back up after a History edit, so it is not sampled any more`],
  );
});

test("the same service live again after a picked-up taper: the key stays forgotten until it reopens, and a failed close is held and retried", async (t) => {
  useClock(t);
  const { s, said } = await taperScene(t);
  const held = attendanceRecorder as unknown as { forgotten: Set<string>; adopted: unknown };
  const a = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, startedAt: new Date(Date.now() - 120 * MIN).toISOString() } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  // Picked up, not yet reopened: an establish waiting on the store would still drop the pre-edit copy it read.
  assert.ok(attendanceRecorder.getCurrent(), "the taper was not picked back up");
  assert.ok(held.forgotten.has(s.live), "the key left forgotten before the record reopened");
  assert.ok(held.adopted);

  advance(t, MIN);
  await tick(s.live.split(":")[1]!); // the same service goes live again
  assert.equal(attendanceRecorder.getOpenRecord()?.serviceKey, s.live, "the record did not reopen");
  assert.equal(held.adopted, null);
  assert.ok(!held.forgotten.has(s.live), "the reopened record is still counted as forgotten");

  advance(t, MIN);
  t.mock.method(attendanceStore, "upsert", async () => {
    throw new Error("disk full");
  });
  await stoppedTick(); // closes; the closing save fails
  const dropped = said.text("log", "warn", "error", "info").filter((l) => l.includes("could not save") && l.includes("changed in History meanwhile"));
  assert.deepEqual(dropped, [], "the closing save was dropped as an edit's");
  assert.equal(attendanceRecorder.isHolding(s.live), true, "the closed record is not held for a retry");
});

test("an edit of a service whose taper is over, or never ran, logs nothing about a taper", async (t) => {
  useClock(t);
  const said = recordConsole(t);
  t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: COUNTS }));
  const s = await scene(t);
  await tick(`pOpen${n}`);
  await stoppedTick();
  advance(t, 2 * 60 * MIN); // well past the taper
  assert.notEqual(recordingOpen(s.live), "taper");
  const a = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, endedAt: new Date(Date.now() - 90 * MIN).toISOString() } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  assert.deepEqual(said.text("log", "warn", "error", "info").filter((l) => l.includes("[attendance-recorder]")), []);
});
