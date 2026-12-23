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
const { mergingKeys } = await import("./service-recorder.js");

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

  /** Two services recorded and saved, and a merge of the first into the
   *  second held open after it has forgotten both and before anything moved. */
  async function mergeHeldOpen(t: TestContext, rec: Recorder, opts: { sourceOpen?: boolean } = {}) {
    const keyA = `75953:${planId}:occ-a`;
    const keyB = `75953:${planId}:occ-b`;
    await tick("2026-10-18T14:00:00.000Z", "occ-a", "doors");
    await tick("2026-10-18T16:05:00.000Z", "occ-b", "welcome"); // A closes and is saved
    await tick("2026-10-18T18:10:00.000Z", "occ-c", "other"); // and B
    for (let i = 0; i < 100 && !((await rec.store.get(keyA)) && (await rec.store.get(keyB))); i++) await settle();
    assert.ok((await rec.store.get(keyA)) && (await rec.store.get(keyB)), "setup: the two services were never saved");
    // The source resumed in the recorders and closed again: each still holds
    // its record (the taper and a resume read it), closed. One still open is
    // refused a merge (assertNotLive), so it never reaches the mark.
    if (opts.sourceOpen) {
      await tick("2026-10-18T20:00:00.000Z", "occ-a", "doors");
      await tick("2026-10-18T20:01:00.000Z", "occ-a", null);
      assert.equal(rec.getCurrent()?.serviceKey, keyA, "setup: the source is not this recorder's record");
    }
    // Long enough after that occ-c is no longer live.
    mock.timers.setTime(Date.parse("2026-10-18T22:00:00.000Z"));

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
    // However the test ends, let the merge finish: the next test's waits behind it.
    t.after(async () => {
      open();
      await merging.catch(() => undefined);
    });
    const first = await Promise.race([arrived.then(() => null), merging.then(() => "the merge never reached the archive", String)]);
    assert.equal(first, null, "setup: the merge ended before it moved anything");
    const finish = async () => {
      open();
      await merging;
      for (let i = 0; i < 20; i++) await settle();
    };
    return { keyA, keyB, finish };
  }

  /** As mergeHeldOpen, held instead once the raw files are moved and before
   *  the records: replacing files and removing a folder, which no deadline
   *  stops. Resolves `done` with what the merge ended with. */
  async function mergeStuckWriting(t: TestContext, rec: Recorder) {
    const keyA = `75953:${planId}:occ-a`;
    const keyB = `75953:${planId}:occ-b`;
    await tick("2026-10-18T14:00:00.000Z", "occ-a", "doors");
    await tick("2026-10-18T16:05:00.000Z", "occ-b", "welcome");
    await tick("2026-10-18T18:10:00.000Z", "occ-c", "other");
    for (let i = 0; i < 100 && !((await rec.store.get(keyA)) && (await rec.store.get(keyB))); i++) await settle();
    assert.ok((await rec.store.get(keyA)) && (await rec.store.get(keyB)), "setup: the two services were never saved");
    mock.timers.setTime(Date.parse("2026-10-18T22:00:00.000Z"));
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    const realMergeInto = sampleArchive.mergeInto.bind(sampleArchive);
    t.mock.method(sampleArchive, "mergeInto", async (...args: Parameters<typeof realMergeInto>) => {
      const moved = await realMergeInto(...args);
      reached();
      await opened;
      return moved;
    });
    const done = mergeServiceRecords(keyA, keyB).then(() => "merged", (err: unknown) => err);
    t.after(async () => {
      open();
      await done;
    });
    const first = await Promise.race([arrived.then(() => null), done.then(() => "the merge never moved the raw files")]);
    assert.equal(first, null, "setup: the merge ended before it moved the raw files");
    return { keyA, keyB, open, done };
  }

  /** Ticks that change the open record on `occ` (an item change, a sample),
   *  then the debounced save. */
  async function changeAndSave(occ: string, key: string, rec: Recorder, done: (r: Rec | null) => boolean): Promise<Rec | null> {
    await tick("2026-10-18T22:00:10.000Z", occ, "song");
    await tick("2026-10-18T22:00:45.000Z", occ, "song");
    mock.timers.tick(61_000);
    // The write is real file I/O, which the mocked clock does not drive, so wait
    // in real time for it to land: 15 s, inside the test's 20 s, so load cannot
    // turn a slow write red; it is a hang detector, not a measure.
    const deadline = performance.now() + 15_000;
    while (!done(await rec.store.get(key)) && performance.now() < deadline) await settle();
    return rec.store.get(key);
  }

  for (const { name, rec } of RECORDERS) {
    it(`${name}: a merge that fails leaves both services recordable`, { timeout: 20_000 }, async (t) => {
      const keyA = `75953:${planId}:occ-a`;
      const keyB = `75953:${planId}:occ-b`;
      await tick("2026-10-18T14:00:00.000Z", "occ-a", "doors");
      await tick("2026-10-18T16:05:00.000Z", "occ-b", "welcome");
      await tick("2026-10-18T18:10:00.000Z", "occ-c", "other");
      for (let i = 0; i < 100 && !((await rec.store.get(keyA)) && (await rec.store.get(keyB))); i++) await settle();
      assert.ok((await rec.store.get(keyA)) && (await rec.store.get(keyB)), "setup: the two services were never saved");
      mock.timers.setTime(Date.parse("2026-10-18T22:00:00.000Z"));
      // It fails after the keys are marked: inside the merge, at the raw step.
      t.mock.method(sampleArchive, "mergeInto", async () => {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      });
      await assert.rejects(mergeServiceRecords(keyA, keyB), /EIO|could not be read|input\/output/i);
      await tick("2026-10-18T22:00:00.000Z", "occ-a", "doors");
      assert.equal(rec.getCurrent()?.serviceKey, keyA, `${name}: a merge that failed left the source unrecordable`);
      await tick("2026-10-18T22:30:00.000Z", "occ-b", "welcome");
      assert.equal(rec.getCurrent()?.serviceKey, keyB, `${name}: a merge that failed left the target unrecordable`);
    });

    // The recorder guard drops an establish of a marked key, and an establish
    // with a marked key as its outgoing record would not retry that record's
    // failed save or publish it. Both are reachable only if a recorder holds a
    // marked key as its record while the merge runs. A merge refuses a live
    // service, and forgets both keys in every recorder in the same synchronous
    // step that marks them, so none does: an open record of the source that is
    // no longer live is dropped there, and the next tick's key change has no
    // outgoing record of a marked key.
    it(`${name}: while a merge runs, no recorder holds a key it marked, and no key change saves one`, { timeout: 20_000 }, async (t) => {
      // The first moment the keys are marked: the hold is taken inside the mark.
      const atMark: string[] = [];
      const realWithHold = sampleArchive.withHold.bind(sampleArchive);
      t.mock.method(sampleArchive, "withHold", (...args: Parameters<typeof realWithHold>) => {
        if (atMark.length === 0 && mergingKeys().length > 0) {
          for (const { rec: r } of RECORDERS) {
            const held = r.getCurrent()?.serviceKey;
            atMark.push(held && mergingKeys().includes(held) ? `holds ${held}` : "clear");
          }
        }
        return realWithHold(...args);
      });
      const { finish, keyA, keyB } = await mergeHeldOpen(t, rec, { sourceOpen: true });
      assert.deepEqual(atMark, ["clear", "clear", "clear"], "a recorder held a key when the merge marked it");
      assert.deepEqual(mergingKeys(), [keyA, keyB].sort(), "setup: the merge has not marked its keys");
      for (const { name: other, rec: r } of RECORDERS) {
        const held = r.getCurrent()?.serviceKey ?? null;
        assert.ok(held === null || !mergingKeys().includes(held), `${other} holds ${held}, which the merge marked`);
        assert.equal(mergingKeys().some((k) => (r as unknown as { isRecording(k: string): boolean }).isRecording(k)), false, `${other} is recording a marked key`);
      }
      const saves: string[] = [];
      const store = rec.store as unknown as { upsert(r: Rec): Promise<void> };
      const realUpsert = store.upsert.bind(store);
      t.mock.method(store, "upsert", async (r: Rec) => {
        saves.push(r.serviceKey);
        return realUpsert(r);
      });
      // A key change while the merge runs.
      await tick("2026-10-18T22:00:00.000Z", "occ-c", "other");
      assert.ok(!saves.some((k) => mergingKeys().includes(k)), `${name}: a key change saved a marked record: ${saves.join(", ")}`);
      await finish();
    });

    it(`${name}: does not resume the merged-away source mid-merge, and records the occurrence afresh after`, { timeout: 20_000 }, async (t) => {
      const { keyA, finish } = await mergeHeldOpen(t, rec);

      // The source's occurrence comes live again while the merge works.
      await tick("2026-10-18T22:00:00.000Z", "occ-a", "doors");
      assert.equal(rec.getCurrent(), null, `${name}: established the source while the merge held it`);
      await finish();
      assert.equal(await rec.store.get(keyA), null, `${name}: the merged-away source is still stored`);
      assert.ok(logs.some((l) => l.includes(keyA) && l.includes("read again on the next tick")), `${name}: the drop was not logged`);

      // The next tick, the merge done: a new recording of that occurrence, not the merged-away one.
      await tick("2026-10-18T22:00:05.000Z", "occ-a", "doors");
      const cur = rec.getCurrent();
      assert.equal(cur?.serviceKey, keyA, `${name}: did not pick the service up after the merge`);
      assert.equal(cur?.startedAt, "2026-10-18T22:00:05.000Z", `${name}: resumed the merged-away record`);
      const saved = await changeAndSave("occ-a", keyA, rec, (r) => r !== null);
      assert.equal(saved?.startedAt, "2026-10-18T22:00:05.000Z", `${name}: the merged-away source was saved again`);
    });

    // A merge stuck replacing files cannot be stopped, and held both services
    // unrecordable until it ended: a service that went live meanwhile recorded
    // nothing. Past the merge's deadline a recording goes ahead, and the merge
    // stops before it changes or deletes that service's records.
    it(`${name}: a recording starts on a key a stuck merge holds past its deadline, and the merge leaves its records alone`, { timeout: 20_000 }, async (t) => {
      const warns = captureConsole(t, "warn");
      const { keyA, keyB, open, done } = await mergeStuckWriting(t, rec);
      const before = JSON.stringify(await rec.store.get(keyB));
      // Before the deadline the establish is dropped, as in the open phase.
      await tick("2026-10-18T22:00:05.000Z", "occ-a", "doors");
      assert.equal(rec.getCurrent(), null, `${name}: established the source before the merge's deadline`);
      // Past it, the merge still marking both keys: the recording starts.
      await tick("2026-10-18T22:00:10.000Z", "occ-a", "doors");
      assert.deepEqual(mergingKeys(), [keyA, keyB].sort(), "setup: the merge was no longer marking its keys");
      assert.equal(rec.getCurrent()?.serviceKey, keyA, `${name}: a stuck merge kept a live service from recording`);
      assert.ok(warns.some((l) => l.includes("[archive] a recording started on") && l.includes(keyA)), "the give-way was not logged");
      open();
      const ended = await done;
      assert.ok(ended instanceof Error && /recording right now/.test(ended.message), `the merge went on over a recording: ${String(ended)}`);
      assert.ok(await rec.store.get(keyA), `${name}: the merge deleted the record a recording had just resumed`);
      assert.equal(JSON.stringify(await rec.store.get(keyB)), before, `${name}: the merge changed the target's record`);
      assert.equal(rec.getCurrent()?.serviceKey, keyA, `${name}: the recording did not survive the merge ending`);
    });

    it(`${name}: a recording that starts while a merge past its deadline writes this record keeps the source's record`, { timeout: 20_000 }, async (t) => {
      captureConsole(t, "warn");
      const keyA = `75953:${planId}:occ-a`;
      const keyB = `75953:${planId}:occ-b`;
      await tick("2026-10-18T14:00:00.000Z", "occ-a", "doors");
      await tick("2026-10-18T16:05:00.000Z", "occ-b", "welcome");
      await tick("2026-10-18T18:10:00.000Z", "occ-c", "other");
      for (let i = 0; i < 100 && !((await rec.store.get(keyA)) && (await rec.store.get(keyB))); i++) await settle();
      mock.timers.setTime(Date.parse("2026-10-18T22:00:00.000Z"));
      // The merge's write of this store's target record is slow: the service
      // comes live past the deadline, between that write and the source's delete.
      const store = rec.store as unknown as { upsert(r: Rec): Promise<void> };
      const realUpsert = store.upsert.bind(store);
      let fired = false;
      t.mock.method(store, "upsert", async (r: Rec) => {
        await realUpsert(r);
        if (!fired && r.serviceKey === keyB && mergingKeys().length > 0) {
          fired = true;
          await tick("2026-10-18T22:00:10.000Z", "occ-a", "doors");
        }
      });
      const ended = await mergeServiceRecords(keyA, keyB).then(() => "merged", (err: unknown) => err);
      assert.ok(fired, "setup: the merge never wrote the target record");
      assert.equal(rec.getCurrent()?.serviceKey, keyA, `${name}: the recording did not start`);
      assert.ok(ended instanceof Error && /recording right now/.test(ended.message), `the merge went on over a recording: ${String(ended)}`);
      assert.ok(await rec.store.get(keyA), `${name}: the merge deleted the record a recording had just resumed`);
    });

    it(`${name}: does not resume the target's pre-merge copy mid-merge and save it over the merge`, { timeout: 20_000 }, async (t) => {
      const { keyB, finish } = await mergeHeldOpen(t, rec);

      // The target's occurrence comes live again while the merge works.
      await tick("2026-10-18T22:00:00.000Z", "occ-b", "welcome");
      assert.equal(rec.getCurrent(), null, `${name}: established the target while the merge held it`);
      await finish();
      // Something only the target as the merge left it carries.
      const merged = (await rec.store.get(keyB)) as (Rec & { planTitle: string }) | null;
      assert.ok(merged, "setup: the merge left no target");
      await (rec.store as unknown as { upsert(r: unknown): Promise<void> }).upsert({ ...merged, planTitle: "as merged" });

      // After: the target as the merge left it, not the copy from before.
      await tick("2026-10-18T22:00:05.000Z", "occ-b", "welcome");
      const cur = rec.getCurrent() as (Rec & { planTitle: string }) | null;
      assert.equal(cur?.serviceKey, keyB, `${name}: did not pick the service up after the merge`);
      assert.equal(cur?.planTitle, "as merged", `${name}: resumed the target as it was before the merge`);
      // Landed: the record now carries the item ticked since, or lost the marker.
      const savedSince = (r: Rec | null) => {
        const x = r as { planTitle?: string; items?: { itemId: string }[] } | null;
        return x?.planTitle !== "as merged" || (x.items ?? []).some((i) => i.itemId === "song");
      };
      const saved = (await changeAndSave("occ-b", keyB, rec, savedSince)) as
        | (Rec & { planTitle: string })
        | null;
      assert.equal(saved?.planTitle, "as merged", `${name}: saved the pre-merge target over the merge`);
    });
  }
});
