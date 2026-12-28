// The builders in history-records.ts give records the app itself takes: what an archive
// import checks a record for, the stores, and the rules that work out a record's own
// figures and names.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { attendanceRecord, baptismSession, splItem, splRecord, timelineItem, timelineRecord, older, olderItem, without } from "./history-records.js";
import { tempDataDir } from "./temp-data-dir.js";

tempDataDir("stage-history-records-", { home: true });

const { baptismSessions, keyedRecords } = await import("../archive/archive-check.js");
const { attendanceStats } = await import("../attendance-aggregate.js");
const { attendanceStore } = await import("../attendance-store.js");
const { baptismStore } = await import("../baptism-store.js");
const { runLengthSec } = await import("../history-item-times.js");
const { recordOccurrence } = await import("../service-recorder.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { baptismSessionId } = await import("../../types/stage.js");

describe("each record is one the app takes, unchanged", () => {
  // The check writes back each time as the store spells it, so `kept` is compared too.
  it("timeline", async () => {
    const services = { a: timelineRecord() };
    assert.deepEqual(keyedRecords("service-timeline.json", { services }), { kept: [timelineRecord()], flagged: [] });
    await serviceTimelineStore.upsert(timelineRecord());
    serviceTimelineStore.invalidate(); // read back from the file
    assert.deepEqual(await serviceTimelineStore.get("st1:p1:t1"), timelineRecord());
  });

  it("attendance", async () => {
    const services = { a: attendanceRecord() };
    assert.deepEqual(keyedRecords("attendance-history.json", { services }), { kept: [attendanceRecord()], flagged: [] });
    await attendanceStore.upsert(attendanceRecord());
    attendanceStore.invalidate();
    assert.deepEqual(await attendanceStore.get("st1:p1:t1"), attendanceRecord());
  });

  it("sound levels", async () => {
    const services = { a: splRecord() };
    assert.deepEqual(keyedRecords("spl-history.json", { services }), { kept: [splRecord()], flagged: [] });
    await splHistoryStore.upsert(splRecord());
    splHistoryStore.invalidate();
    assert.deepEqual(await splHistoryStore.get("st1:p1:t1"), splRecord());
  });

  it("baptism session", async () => {
    assert.deepEqual(baptismSessions({ sessions: [baptismSession()] }), { kept: [baptismSession()], flagged: [] });
    await baptismStore.addSession(baptismSession());
    assert.deepEqual(await baptismStore.listSessions(), [baptismSession()]);
  });
});

describe("each record agrees with itself", () => {
  it("is keyed by its own service type, plan and occurrence, the same in every store", () => {
    for (const r of [timelineRecord(), attendanceRecord(), splRecord()]) {
      assert.equal(r.serviceKey, `${r.serviceTypeId}:${r.planId}:${recordOccurrence(r)}`);
      assert.equal(r.serviceKey, baptismSession().serviceKey);
    }
  });

  it("opened with its first item, and its items ran inside it", () => {
    for (const r of [timelineRecord(), splRecord()]) {
      assert.equal(r.openingItemId, r.items[0]!.itemId);
      for (const i of r.items) assert.ok(i.startedAt >= r.startedAt && i.endedAt! <= r.endedAt!);
    }
  });

  it("holds the figures its own samples and stamps give", () => {
    const { samples, ...rest } = attendanceRecord();
    assert.deepEqual({ ...rest, ...attendanceStats(samples) }, rest);
    assert.equal(rest.totalAttendance, rest.attendanceBaseline! + samples.at(-1)!.attendance);
    assert.equal(timelineItem().actualDurationSec, runLengthSec(timelineItem().startedAt, timelineItem().endedAt));
    assert.equal(baptismSession().id, baptismSessionId(baptismSession().startedAt));
  });
});

/** Every object and list in `v`, itself included. */
const objectsIn = (v: unknown): object[] => (typeof v === "object" && v !== null ? [v, ...Object.values(v).flatMap(objectsIn)] : []);

for (const build of [timelineRecord, timelineItem, attendanceRecord, splRecord, splItem, baptismSession]) {
  it(`${build.name}: two calls share no object`, () => {
    const first = new Set(objectsIn(build()));
    assert.deepEqual(objectsIn(build()).filter((o) => first.has(o)), []);
  });
}

it("a field the test gives replaces the one here, null and an empty list included", () => {
  assert.deepEqual(timelineRecord({ serviceKey: "k", endedAt: null, items: [] }), { ...timelineRecord(), serviceKey: "k", endedAt: null, items: [] });
  assert.deepEqual(timelineItem({ title: "Talk" }), { ...timelineItem(), title: "Talk" });
  assert.deepEqual(attendanceRecord({ samples: [], minOccupancy: null }), { ...attendanceRecord(), samples: [], minOccupancy: null });
  assert.deepEqual(splRecord({ meterId: null }), { ...splRecord(), meterId: null });
  assert.deepEqual(splItem({ metrics: {} }), { ...splItem(), metrics: {} });
  assert.deepEqual(baptismSession({ people: [] }), { ...baptismSession(), people: [] });
});

it("a field taken off is absent, not undefined, and the record it came from keeps it", () => {
  const whole = timelineItem();
  const bare = without(whole, "preService", "title");
  assert.deepEqual(Object.keys(whole).filter((k) => !Object.hasOwn(bare, k)), ["title", "preService"]);
  assert.deepEqual({ ...bare, title: whole.title, preService: whole.preService }, whole);
});

it("an older install's record and item lack what was added since, and nothing else", () => {
  const lacks = (whole: object, old: object) => Object.keys(whole).filter((k) => !Object.hasOwn(old, k)).sort();
  assert.deepEqual(lacks(timelineRecord(), older(timelineRecord())), ["openingItemId", "pacingResetAt"]);
  assert.deepEqual(lacks(splRecord(), older(splRecord())), ["openingItemId"]);
  assert.deepEqual(lacks(timelineItem(), olderItem()), ["preService"]);
});
