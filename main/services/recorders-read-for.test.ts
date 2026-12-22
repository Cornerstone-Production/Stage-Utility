// Every live consumer files a reading only under the plan it was read for.
//
// The live poller reads Planning Center Live for the followed plan, then hands the reading to the four consumers a
// few microtask hops later. An operator's plan switch landing in those hops left the reading of the plan left behind
// to be filed under the plan followed now: its live item went into that plan's SPL record, and from there out to the
// public ServiceCue page (servicecue-live-follows-plan.test.ts drives that end to end). So each consumer is handed the
// plan the reading was read for and refuses one that is not the plan followed when it acts.
//
// A refused reading skips that one tick and nothing more: it never ends, closes, splits or restarts a record (while
// Planning Center reports a service live, nothing may stop its recording). The ordinary Sunday, two services with a
// real switch between them, records both exactly as before the stamp existed: that describe block passes unchanged
// on the code before this change, which ignores the stamp argument.
//
// Driven through the real recorders' onLiveTick in live-poller.ts order, on a stubbed stage state.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";

import type { LiveReadFor, PcoLiveDTO } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-recorders-read-for-", { home: true });

const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });

const { stageController } = await import("./stage-controller.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { splRecorder } = await import("./spl-recorder.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { baptismTimerService } = await import("./baptism-timer-service.js");
const { baptismTriggersStore } = await import("./baptism-triggers-store.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

type Rec = { serviceKey: string; endedAt: string | null; items?: { itemId: string; endedAt: string | null }[] };
type Held = {
  current: Rec | null;
  currentKey: string | null;
  lastLiveAt: number;
  stoppedAt: number;
  splitOnRamp: unknown;
  lastAiring: unknown;
  inheritedAiring: unknown;
  lastItemId?: string | null;
  forget(key: string): boolean;
  getRecord(key: string): Promise<Rec | null>;
  onLiveTick(live: PcoLiveDTO, readFor: LiveReadFor): Promise<void>;
};
const RECORDERS: [string, Held][] = [
  ["spl-recorder", splRecorder as unknown as Held],
  ["attendance-recorder", attendanceRecorder as unknown as Held],
  ["service-timeline-recorder", serviceTimelineRecorder as unknown as Held],
];

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const TYPE = "75953";
/** 9am and 11am Chicago. */
const NINE = Date.parse("2026-11-08T15:00:00.000Z");
const ELEVEN = NINE + 120 * MIN;
const START = new Map([
  ["occ-9", NINE],
  ["occ-11", ELEVEN],
]);

/** The plan the stage state follows; the stub reads it each call, as the real one would. */
let followed = { serviceTypeId: TYPE, planId: "" };
const planOf = (planId: string): LiveReadFor => ({ serviceTypeId: TYPE, planId });

function reading(atMs: number, occ: string, itemId: string | null, since = atMs): PcoLiveDTO {
  return {
    mode: itemId ? "item" : "preservice",
    currentItemId: itemId,
    label: itemId,
    itemType: itemId ? "item" : null,
    lengthSec: null,
    liveStartAt: itemId ? iso(since) : null,
    targetAt: null,
    serverNow: iso(atMs),
    currentItemTitle: itemId,
    nextItemTitle: null,
    serviceTimeId: occ,
    serviceTimeStartsAt: iso(START.get(occ)!),
    serviceEnded: false,
    beforeServiceStart: false,
  };
}

/** One poller tick to the three recorders, in live-poller.ts order, stamped as read for `readFor`. */
async function tick(atMs: number, readFor: LiveReadFor, occ: string, itemId: string | null, since?: number): Promise<void> {
  mock.timers.setTime(atMs);
  const live = reading(atMs, occ, itemId, since);
  await splRecorder.onLiveTick(live, readFor);
  await attendanceRecorder.onLiveTick(live, readFor);
  await serviceTimelineRecorder.onLiveTick(live, readFor);
}

let n = 0;
let planA = "";
let planB = "";
const keys = () => [planA, planB].flatMap((p) => [...START.keys()].map((occ) => `${TYPE}:${p}:${occ}`));

beforeEach((t) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  captureConsole(t as TestContext, "log", "warn", "error");
  planA = `read-for-a-${++n}`;
  planB = `read-for-b-${n}`;
  followed = { serviceTypeId: TYPE, planId: planA };
  (stageController as unknown as { getState(): unknown }).getState = () => ({
    serviceTypeId: followed.serviceTypeId,
    serviceTypeName: "Service",
    planId: followed.planId,
    planTitle: `Plan ${followed.planId}`,
    planSeriesTitle: null,
  });
  for (const [, rec] of RECORDERS) {
    rec.current = null;
    rec.currentKey = null;
    rec.lastLiveAt = 0;
    rec.stoppedAt = 0;
    rec.splitOnRamp = null;
    rec.lastAiring = null;
    rec.inheritedAiring = null;
  }
});

afterEach(() => {
  for (const [, rec] of RECORDERS) {
    for (const key of keys()) rec.forget(key);
    rec.current = null;
    rec.currentKey = null;
  }
  mock.timers.tick(61_000);
  mock.timers.reset();
});

describe("a reading of a plan no longer followed skips that one tick", () => {
  for (const [what, left] of [
    ["on another item (it would be filed under this plan)", (at: number) => reading(at, "occ-9", "canary-left-plan-item")],
    ["on no item (it would close the record open now)", (at: number) => reading(at, "occ-9", null)],
  ] as const) {
    it(`a live service keeps one continuous record through a refused reading ${what}`, async () => {
      const key = `${TYPE}:${planA}:occ-9`;
      await tick(NINE, planOf(planA), "occ-9", "welcome");
      await tick(NINE + 2 * MIN, planOf(planA), "occ-9", "welcome", NINE);

      // Read for the plan the operator left; the switch back to this one landed before the recorders saw it.
      mock.timers.setTime(NINE + 4 * MIN);
      const refused = left(NINE + 4 * MIN);
      for (const [, rec] of RECORDERS) await rec.onLiveTick(refused, planOf(planB));

      for (const [name, rec] of RECORDERS) {
        assert.equal(rec.current?.serviceKey, key, `${name}: the refused reading moved the record`);
        assert.equal(rec.current?.endedAt, null, `${name}: the refused reading ended the live service's record`);
      }

      await tick(NINE + 6 * MIN, planOf(planA), "occ-9", "welcome", NINE);
      for (const [name, rec] of RECORDERS) {
        assert.equal(rec.current?.serviceKey, key, `${name}: split after the refused reading`);
        assert.equal(rec.current?.endedAt, null, name);
        if (rec.current?.items) {
          assert.deepEqual(
            rec.current.items.map((i) => [i.itemId, i.endedAt]),
            [["welcome", null]],
            `${name}: the refused reading's item was filed, or the live item was closed and reopened`,
          );
        }
      }
    });
  }

  it("the attendance recorder refuses a reading whose plan was switched away while it read its settings", async (t) => {
    const key = `${TYPE}:${planA}:occ-9`;
    await tick(NINE, planOf(planA), "occ-9", "welcome");
    const attendance = attendanceRecorder as unknown as Held;
    assert.equal(attendance.current?.serviceKey, key);

    // Read for B, followed when the tick began; the operator switches back to A while the settings read is out.
    followed = { serviceTypeId: TYPE, planId: planB };
    const get = settingsStore.get.bind(settingsStore);
    t.mock.method(settingsStore, "get", async () => {
      const s = await get();
      followed = { serviceTypeId: TYPE, planId: planA };
      return s;
    });
    mock.timers.setTime(NINE + 2 * MIN);
    await attendance.onLiveTick(reading(NINE + 2 * MIN, "occ-11", null), planOf(planB));
    t.mock.restoreAll();

    assert.equal(attendance.current?.serviceKey, key, "a reading of the plan left moved the attendance record");
    assert.equal(attendance.current?.endedAt, null, "a reading of the plan left closed the live service's attendance record");
  });
});

describe("the ordinary Sunday: two services with a real switch between them", () => {
  it("records both services of one plan across its service-time change", async () => {
    await tick(NINE, planOf(planA), "occ-9", "welcome");
    await tick(NINE + 30 * MIN, planOf(planA), "occ-9", "message", NINE + 30 * MIN);
    await tick(ELEVEN, planOf(planA), "occ-11", "welcome", ELEVEN);
    await tick(ELEVEN + 30 * MIN, planOf(planA), "occ-11", "message", ELEVEN + 30 * MIN);

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, `${TYPE}:${planA}:occ-11`, name);
      assert.equal(rec.current?.endedAt, null, name);
      const nine = await rec.getRecord(`${TYPE}:${planA}:occ-9`);
      assert.equal(nine?.endedAt, iso(ELEVEN), `${name}: the 9am was not closed when the 11am began`);
    }
  });

  it("records both services when the operator switches plans between them", async () => {
    await tick(NINE, planOf(planA), "occ-9", "welcome");
    await tick(NINE + 30 * MIN, planOf(planA), "occ-9", "message", NINE + 30 * MIN);
    followed = { serviceTypeId: TYPE, planId: planB };
    await tick(ELEVEN, planOf(planB), "occ-11", "welcome", ELEVEN);
    await tick(ELEVEN + 30 * MIN, planOf(planB), "occ-11", "message", ELEVEN + 30 * MIN);

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, `${TYPE}:${planB}:occ-11`, name);
      assert.equal(rec.current?.endedAt, null, name);
      const first = await rec.getRecord(`${TYPE}:${planA}:occ-9`);
      assert.equal(first?.endedAt, iso(ELEVEN), `${name}: the first plan's service was not closed when the second began`);
    }
  });
});

describe("the baptism timer", () => {
  const TESTIMONY = "testimony-item";
  const live = (itemId: string) => ({ ...reading(NINE, "occ-9", itemId), label: itemId });

  beforeEach(async () => {
    baptismTimerService.reset();
    await baptismTriggersStore.set(planA, { testimonyItemId: TESTIMONY, baptismItemId: null });
  });

  it("does not start from, or remember the item of, a reading of a plan no longer followed", async () => {
    await baptismTimerService.onLiveTick(live("welcome"), planOf(planA));
    await baptismTimerService.onLiveTick(live(TESTIMONY), planOf(planB));
    assert.equal(baptismTimerService.getState().phase, "idle", "a reading of the plan left started the timer");
    assert.deepEqual((baptismTimerService as unknown as { liveItem: unknown }).liveItem, { id: "welcome", title: "welcome" });

    await baptismTimerService.onLiveTick(live(TESTIMONY), planOf(planA));
    assert.equal(baptismTimerService.getState().phase, "testimony", "the followed plan's own reading did not start it");
  });

  it("does not start a session when the plan moves while it reads the triggers", async (t) => {
    // An item of its own first: the timer acts only on a change of item, and the last test ended on the testimony.
    await baptismTimerService.onLiveTick(live("welcome"), planOf(planA));
    const get = baptismTriggersStore.get.bind(baptismTriggersStore);
    t.mock.method(baptismTriggersStore, "get", async (planId: string | null) => {
      const triggers = await get(planId);
      followed = { serviceTypeId: TYPE, planId: planB };
      return triggers;
    });
    await baptismTimerService.onLiveTick(live(TESTIMONY), planOf(planA));
    assert.equal(baptismTimerService.getState().phase, "idle", "a session was started, and named, under the plan switched to");
  });
});

// ensureRecord keys the record by the plan the reading was READ FOR, not by the plan followed when it runs.
//
// Both callers (ItemRecorder.onLiveTick and AttendanceRecorder.onLiveTick) refuse a reading of a plan no longer
// followed in the same synchronous run as ensureRecord's first line, so through onLiveTick the stamp and the
// followed plan are always equal there and the keying cannot be told apart from reading the state. This drives
// ensureRecord itself, the seam a future caller with an await between its check and this call would reach: with the
// stamp and the state disagreeing, the record is the stamp's plan's. Reverting the keying to
// `const st = stageController.getState()` files it under the followed plan and fails here; nothing else does.
describe("ensureRecord keys the record by the plan the reading was read for", () => {
  type Establishes = Held & { ensureRecord(live: PcoLiveDTO, readFor: LiveReadFor, gapSinceLive?: number): Promise<void> };
  for (const [name, rec] of RECORDERS) {
    it(`${name}: a reading of the plan left, reaching ensureRecord, is never filed under the plan followed now`, async () => {
      // Followed: B. The reading was read for A.
      followed = { serviceTypeId: TYPE, planId: planB };
      mock.timers.setTime(NINE);
      await (rec as Establishes).ensureRecord(reading(NINE, "occ-9", "canary-left-plan-item"), planOf(planA));
      assert.equal(rec.currentKey, `${TYPE}:${planA}:occ-9`, `${name}: keyed by the plan followed, not the plan read for`);
      assert.equal(rec.current?.serviceKey, `${TYPE}:${planA}:occ-9`, name);
      assert.equal(await rec.getRecord(`${TYPE}:${planB}:occ-9`), null, `${name}: the left plan's reading opened a record under the followed plan`);
    });
  }
});
