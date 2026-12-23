// A History merge re-keyed the baptism sessions already saved for the service
// merged away, but not the one the timer was still running: that session kept
// the key it took at start and was saved under it at Finish, a key that no
// longer names a recording, so it fell off the merged service's History page.
// The timer's session, and any failed save naming the merged-away service,
// now follow the merge to its target.
//
// Driven through the real merge route, the real recorders opened and closed by
// live ticks, and the real timer and store.

import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { feedLiveTick, loadLiveConsumers, makeLive } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("history-merge-baptism-", { home: true });

const { historyRoutes } = await import("./routes/history-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { attendanceStore } = await import("./attendance-store.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { baptismStore } = await import("./baptism-store.js");
const { stageController } = await import("./stage-controller.js");
const { splRecorder } = await import("./spl-recorder.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { baptismTimerService } = await import("./baptism-timer-service.js");
const { interceptAddSession } = await import("./baptism-save-harness.js");
const { mergeServiceRecords, MergePartlyFailedError } = await import("./history-edit.js");
await loadLiveConsumers();

type Rec = { serviceKey: string; serviceTimeId: string | null; endedAt: string | null };
type Recorder = { forget(key: string): boolean; cancelPersist(): void };
const RECORDERS = [splRecorder, attendanceRecorder, serviceTimelineRecorder] as unknown as Recorder[];
const STORES = [splHistoryStore, attendanceStore, serviceTimelineStore] as unknown as {
  get(k: string): Promise<Rec | null>;
  upsert(r: Rec): Promise<void>;
}[];

let n = 0;

async function tick(planId: string, item: string | null): Promise<void> {
  (stageController as unknown as { getState(): unknown }).getState = () => ({
    serviceTypeId: "st1",
    serviceTypeName: "Sunday",
    planId,
    planTitle: "Baptisms",
    planSeriesTitle: null,
  });
  const now = new Date().toISOString();
  await feedLiveTick(
    item
      ? makeLive({ mode: "item", currentItemId: item, label: item, liveStartAt: now, serverNow: now, currentItemTitle: item, serviceTimeId: "t1", serviceTimeStartsAt: now })
      : makeLive({ mode: "none", serverNow: now }),
  );
  for (const r of RECORDERS) r.cancelPersist();
}

/**
 * Service `source` recorded with a baptism session started on it, and closed
 * (the session still running); a closed service `target` the same day.
 */
async function sessionOutlivesItsService(t: TestContext): Promise<{ source: string; target: string }> {
  const plan = `pBap${++n}`;
  await tick(plan, "i1");
  const source = serviceTimelineRecorder.getOpenRecord()!.serviceKey;
  baptismTimerService.setMode("per-person");
  baptismTimerService.start();
  baptismTimerService.baptized();
  await tick(plan, null);
  const target = `st1:${plan}:t2`;
  for (const store of STORES) {
    const r = await store.get(source);
    assert.ok(r, "setup: the source was not saved as it closed");
    await store.upsert({ ...r, serviceKey: target, serviceTimeId: "t2" });
  }
  t.after(() => {
    for (const r of RECORDERS) for (const k of [source, target]) r.forget(k);
    baptismTimerService.reset();
  });
  return { source, target };
}

async function merge(sourceKey: string, targetKey: string): Promise<void> {
  const res = await callRoute(historyRoutes, "/api/history/merge", { method: "POST", body: { sourceKey, targetKey } });
  assert.equal(res.status, 200, res.body);
}

const sessionsOf = async (key: string) => (await baptismTimerService.listSessions()).filter((s) => s.serviceKey === key).map((s) => s.people.length);

test("a session running across a merge of its service finishes under the target, with the target's sessions", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  assert.equal(baptismTimerService.getState().serviceKey, source);

  await merge(source, target);

  assert.equal(baptismTimerService.getState().serviceKey, target);
  assert.equal((await baptismStore.loadCurrent())?.serviceKey, target, "the move was not saved");
  baptismTimerService.finish();
  assert.deepEqual(await sessionsOf(target), [1]);
  assert.deepEqual(await sessionsOf(source), []);
});

test("a failed save naming the merged-away service follows it, so Rebuild from raw is offered for the target", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  const failing = interceptAddSession(baptismStore, () => Promise.reject(new Error("disk full")));
  try {
    baptismTimerService.finish();
    await failing.settled();
  } finally {
    failing.restore();
  }
  assert.deepEqual(baptismTimerService.getState().saveErrors?.map((e) => e.serviceKey), [source]);

  await merge(source, target);

  assert.deepEqual(baptismTimerService.getState().saveErrors?.map((e) => e.serviceKey), [target]);
});

test("a session on another service is left where it is", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  baptismTimerService.reset();
  // The next service is recording, and a session runs on it.
  await tick(`pBap${++n}`, "i1");
  const other = serviceTimelineRecorder.getOpenRecord()!.serviceKey;
  baptismTimerService.start();
  await baptismTimerService.flush();
  t.after(() => {
    for (const r of RECORDERS) r.forget(other);
  });

  await merge(source, target);

  assert.equal(baptismTimerService.getState().serviceKey, other);
  assert.equal((await baptismStore.loadCurrent())?.serviceKey, other);
});

// The merge moves the timer's session and re-keys the saved ones in two steps.
// A Finish between them saves the session under the key the timer holds then:
// the source's if the re-key came first and the move after, which the re-key had
// already passed by. The timer moves first, so a Finish between ends under the target.
test("a Finish between the merge's two baptism steps saves the session under the target", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  const saves = interceptAddSession(baptismStore);
  const realRekey = baptismStore.rekeyServiceKey.bind(baptismStore);
  let finished = false;
  t.mock.method(baptismStore, "rekeyServiceKey", async (from: string, to: string) => {
    const out = await realRekey(from, to);
    finished = true;
    baptismTimerService.finish(); // lands right after the re-key
    await saves.settled();
    return out;
  });
  try {
    await merge(source, target);
  } finally {
    saves.restore();
  }
  assert.ok(finished, "setup: the re-key never ran");
  assert.deepEqual(await sessionsOf(target), [1], "the session did not end under the target");
  assert.deepEqual(await sessionsOf(source), []);
});

// moveService's save is tried at once; when it fails, the merge says it stopped
// there and the timer's own delayed save must still write the moved state.
test("a failed save of the moved timer state is reported by the merge and written by the retry", async (t) => {
  const lines = captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  const realSave = baptismStore.saveCurrent.bind(baptismStore);
  let failed = 0;
  t.mock.method(baptismStore, "saveCurrent", async (state: Parameters<typeof realSave>[0]) => {
    if (state?.serviceKey === target && failed++ === 0) throw new Error("disk full");
    return realSave(state);
  });

  await assert.rejects(
    mergeServiceRecords(source, target),
    (err: Error) => err instanceof MergePartlyFailedError && /stopped at the baptism sessions record/.test(err.message),
  );
  assert.equal(failed, 1);

  const deadline = Date.now() + 5_000;
  while ((await baptismStore.loadCurrent())?.serviceKey !== target && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await baptismStore.loadCurrent())?.serviceKey, target, `the retry never wrote the moved state\n${lines.join("\n")}`);
});

// The timer's session moves to the target before the saved sessions are re-keyed.
// A merge that stops after that move still says the sessions moved: the caller's
// message to the operator reads the list, and the timer is on the target now.
test("a merge that stops after the timer moved lists the baptism sessions among what moved: the timer's own save failed", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  const realSave = baptismStore.saveCurrent.bind(baptismStore);
  let failed = 0;
  t.mock.method(baptismStore, "saveCurrent", async (state: Parameters<typeof realSave>[0]) => {
    if (state?.serviceKey === target && failed++ === 0) throw new Error("disk full");
    return realSave(state);
  });

  await assert.rejects(mergeServiceRecords(source, target), (err: Error) => {
    assert.ok(err instanceof MergePartlyFailedError, String(err));
    assert.equal(baptismTimerService.getState().serviceKey, target, "setup: the timer did not move");
    assert.deepEqual(err.outcome.moved, ["baptism sessions"]);
    assert.match(err.message, /baptism sessions had already merged/);
    return true;
  });
});

test("a merge that stops after the timer moved lists the baptism sessions among what moved: the re-key failed", async (t) => {
  captureConsole(t, "log", "warn", "error", "info");
  const { source, target } = await sessionOutlivesItsService(t);
  t.mock.method(baptismStore, "rekeyServiceKey", async () => {
    throw new Error("disk full");
  });

  await assert.rejects(mergeServiceRecords(source, target), (err: Error) => {
    assert.ok(err instanceof MergePartlyFailedError, String(err));
    assert.equal(baptismTimerService.getState().serviceKey, target, "setup: the timer did not move");
    assert.deepEqual(err.outcome.moved, ["baptism sessions"]);
    assert.match(err.message, /baptism sessions had already merged/);
    return true;
  });
});
