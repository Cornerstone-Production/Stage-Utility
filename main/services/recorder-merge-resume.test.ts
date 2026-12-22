// A History merge forgets both services in every recorder, then works for a
// while: the raw folders, then each store's record. A recorder tick that
// established the merged-away source in that window cleared the forget,
// found the source record still on disk, resumed it and saved it again, so
// the service the operator merged away came back. An establish of a key a
// merge is working on is now dropped, and read again on the next tick, when
// the merge is done.
//
// Driven through the three real recorders' onLiveTick and the real merge;
// only sampleArchive.mergeInto is wrapped, to hold the merge open after it
// has forgotten both keys.

import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, mock, type TestContext } from "node:test";
import { feedLiveTickSettled, loadLiveConsumers, makeLive } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("recorder-merge-resume-", { home: true });

const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });

const { stageController } = await import("./stage-controller.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { splRecorder } = await import("./spl-recorder.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
await loadLiveConsumers();
const { captureConsole } = await import("./fixtures/capture-console.js");
const { sampleArchive } = await import("./archive/sample-archive.js");
const { mergeServiceRecords } = await import("./history-edit.js");

type Rec = { serviceKey: string; startedAt: string; endedAt: string | null };
type Recorder = {
  current: Rec | null;
  currentKey: string | null;
  lastLiveAt: number;
  forget(key: string): boolean;
  getCurrent(): Rec | null;
  getRecord(key: string): Promise<Rec | null>;
  store: { get(key: string): Promise<Rec | null> };
};

const RECORDERS: { name: string; rec: Recorder }[] = [
  { name: "spl-recorder", rec: splRecorder as unknown as Recorder },
  { name: "attendance-recorder", rec: attendanceRecorder as unknown as Recorder },
  { name: "service-timeline-recorder", rec: serviceTimelineRecorder as unknown as Recorder },
];

async function tick(at: string, occ: string, item: string | null): Promise<void> {
  mock.timers.setTime(Date.parse(at));
  const results = await feedLiveTickSettled(
    makeLive({
      mode: item ? "item" : "none",
      currentItemId: item,
      label: item,
      itemType: null,
      liveStartAt: item ? at : null,
      serverNow: at,
      currentItemTitle: item,
      serviceTimeId: occ,
      beforeServiceStart: false,
    }),
  );
  for (const r of results) if (r.status === "rejected") throw r.reason;
}

const settle = () => new Promise((r) => setImmediate(r));

describe("a recorder tick while a History merge is running", () => {
  let planId = "";
  let n = 0;
  let logs: string[] = [];

  beforeEach((t) => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    logs = captureConsole(t as TestContext, "log");
    captureConsole(t as TestContext, "warn");
    planId = `plan-${++n}`;
    (stageController as unknown as { getState(): unknown }).getState = () => ({
      serviceTypeId: "75953",
      serviceTypeName: "Sunday",
      planId,
      planTitle: "Merge Resume",
      planSeriesTitle: null,
    });
    for (const { rec } of RECORDERS) {
      rec.current = null;
      rec.currentKey = null;
      rec.lastLiveAt = 0;
    }
  });

  afterEach(() => {
    for (const { rec } of RECORDERS) {
      for (const occ of ["occ-a", "occ-b", "occ-c"]) rec.forget(`75953:${planId}:${occ}`);
      rec.current = null;
      rec.currentKey = null;
    }
    mock.timers.tick(61_000);
    mock.timers.reset();
  });

  for (const { name, rec } of RECORDERS) {
    it(`${name}: does not resume the merged-away source mid-merge, and records the occurrence afresh after`, { timeout: 20_000 }, async (t) => {
      const keyA = `75953:${planId}:occ-a`;
      const keyB = `75953:${planId}:occ-b`;
      await tick("2026-10-18T14:00:00.000Z", "occ-a", "doors");
      await tick("2026-10-18T16:05:00.000Z", "occ-b", "welcome"); // A closes and is saved
      await tick("2026-10-18T18:10:00.000Z", "occ-c", "other"); // and B
      for (let i = 0; i < 100 && !((await rec.store.get(keyA)) && (await rec.store.get(keyB))); i++) await settle();
      assert.ok((await rec.store.get(keyA)) && (await rec.store.get(keyB)), "setup: the two services were never saved");
      // Long enough after that occ-c is no longer live.
      mock.timers.setTime(Date.parse("2026-10-18T22:00:00.000Z"));

      // Hold the merge open after it has forgotten both keys and before any record moves.
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      let reached!: () => void;
      const arrived = new Promise<void>((resolve) => (reached = resolve));
      const realMergeInto = sampleArchive.mergeInto.bind(sampleArchive);
      t.mock.method(sampleArchive, "mergeInto", async (...args: Parameters<typeof realMergeInto>) => {
        reached();
        await opened;
        return realMergeInto(...args);
      });
      const merging = mergeServiceRecords(keyA, keyB);
      // However this test ends, let the merge finish: the next test's waits behind it.
      t.after(async () => {
        open();
        await merging.catch(() => undefined);
      });
      const first = await Promise.race([arrived.then(() => null), merging.then(() => "the merge never reached the archive", String)]);
      assert.equal(first, null, "setup: the merge ended before it moved anything");

      // The source's occurrence comes live again while the merge works.
      await tick("2026-10-18T22:00:00.000Z", "occ-a", "doors");
      assert.equal(rec.getCurrent(), null, `${name}: established the source while the merge held it`);
      open();
      await merging;
      for (let i = 0; i < 20; i++) await settle();
      assert.equal(await rec.store.get(keyA), null, `${name}: the merged-away source is still stored`);
      assert.ok(logs.some((l) => l.includes(keyA) && l.includes("read again on the next tick")), `${name}: the drop was not logged`);

      // The next tick, the merge done: a new recording of that occurrence, not the merged-away one.
      await tick("2026-10-18T22:00:05.000Z", "occ-a", "doors");
      const cur = rec.getCurrent();
      assert.equal(cur?.serviceKey, keyA, `${name}: did not pick the service up after the merge`);
      // Resumed, it is saved back on the recorder's next debounced persist. That
      // save is not waited for here (it rides on samples and a 60 s timer); the
      // record the recorder carries on writing into is the evidence.
      assert.equal(cur?.startedAt, "2026-10-18T22:00:05.000Z", `${name}: resumed the merged-away record`);
    });
  }
});
