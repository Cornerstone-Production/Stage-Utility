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

import { captureConsole } from "./fixtures/capture-console.js";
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
  const lines = captureConsole(t, "log", "warn", "error", "info");
  const s = await scene(t);
  advance(t, 11 * MIN);
  const before = await snapshot(s);

  for (const p of PATHS) {
    const a = await p.call(s);
    assert.deepEqual(a, { status: 409, error: STILL_RECORDING["pco-unreachable"], code: "recording-open" }, p.name);
  }

  assert.equal(await snapshot(s), before, "a refused edit changed a record or a raw file");
  const refusals = lines.filter((l) => l.startsWith(`[history] ${s.live}: refused to be `));
  assert.equal(refusals.length, PATHS.length, refusals.join("\n"));
  assert.ok(refusals.every((l) => l.endsWith("its record is still open and no live item has come from Planning Center in 10 minutes (pco-unreachable)")), refusals[0]);
});

test("ticking now: every edit path keeps its own refusal, unchanged", async (t) => {
  useClock(t);
  captureConsole(t, "log", "warn", "error", "info");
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
    const lines = captureConsole(t, "log", "warn", "error", "info");
    const s = await scene(t, feed);
    advance(t, 11 * MIN);
    for (const p of PATHS) {
      assert.deepEqual(await p.call(s), { status: 409, error: text, code: "recording-open" }, `${feed}: ${p.name}`);
    }
    const refusals = lines.filter((l) => l.startsWith(`[history] ${s.live}: refused to be `));
    assert.equal(refusals.length, PATHS.length);
    assert.ok(refusals.every((l) => l.endsWith(`(${feed})`)), refusals[0]);
  });
}

for (const p of PATHS) {
  test(`${p.name}: goes through once a tick closes the record`, async (t) => {
    useClock(t);
    captureConsole(t, "log", "warn", "error", "info");
    const s = await scene(t);
    advance(t, 11 * MIN);
    assert.equal((await p.call(s)).error, STILL_RECORDING["pco-unreachable"]);
    await stoppedTick();
    const a = await p.call(s);
    assert.equal(a.status, 200, `${a.status} ${a.error}`);
  });

  test(`${p.name}: goes through after a restart`, async (t) => {
    useClock(t);
    captureConsole(t, "log", "warn", "error", "info");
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
  captureConsole(t, "log", "warn", "error", "info");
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
    captureConsole(t, "log", "warn", "error", "info");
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
  captureConsole(t, "log", "warn", "error", "info");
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

// The taper is not refused: the edit's forget() drops the attendance
// recorder's copy, and the taper only ever samples into the record it holds,
// so nothing it does after the edit can write over it. The taper's remaining
// samples are not taken, which the edit's own result already stands for.
test("an edit in the attendance taper goes through, and the taper writes nothing over it", async (t) => {
  useClock(t);
  const lines = captureConsole(t, "log", "warn", "error", "info");
  t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: 300, occupancy: 250 } }));
  const s = await scene(t);
  await tick(`pOpen${n}`); // a sample, so the record covered a service
  await stoppedTick();
  advance(t, MIN);
  await stoppedTick(); // a taper sample
  assert.equal(recordingOpen(s.live), "taper");

  const endedAt = new Date(Date.now() - 30_000).toISOString();
  const a = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, endedAt } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  // The taper (60 minutes by default) closed a minute ago: the edit ends what is left of it.
  assert.deepEqual(
    lines.filter((l) => l.startsWith("[attendance-recorder]")),
    [`[attendance-recorder] ${s.live}: a History edit ended the taper with 59 min left`],
  );
  const edited = canonicalJson(await attendanceStore.get(s.live));

  advance(t, MIN);
  await stoppedTick(); // the next taper tick
  const held = attendanceRecorder as unknown as { getCurrent(): unknown; persistTimer: unknown };
  assert.equal(held.getCurrent(), null, "the recorder still holds a copy of the edited record");
  assert.equal(held.persistTimer, null, "a save is queued over the edit");
  assert.equal(canonicalJson(await attendanceStore.get(s.live)), edited);
  assert.equal((await attendanceStore.get(s.live))?.endedAt, endedAt);
});

test("an edit of a service whose taper is over, or never ran, logs no ended taper", async (t) => {
  useClock(t);
  const lines = captureConsole(t, "log", "warn", "error", "info");
  t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: 300, occupancy: 250 } }));
  const s = await scene(t);
  await tick(`pOpen${n}`);
  await stoppedTick();
  advance(t, 2 * 60 * MIN); // well past the taper
  assert.notEqual(recordingOpen(s.live), "taper");
  const a = await send(historyRoutes, "/api/history/window", { method: "POST", body: { serviceKey: s.live, endedAt: new Date(Date.now() - 90 * MIN).toISOString() } });
  assert.equal(a.status, 200, `${a.status} ${a.error}`);
  assert.deepEqual(lines.filter((l) => l.includes("ended the taper")), []);
});
