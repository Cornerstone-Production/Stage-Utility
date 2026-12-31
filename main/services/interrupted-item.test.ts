// The item that was on air when the server stopped, and has gone by the time it is back.
//
// Nobody closed it: it stayed "live" beside the item that really was, and took the service's
// end as its own. Driven through the real stores, the close at start and the real recorders,
// as a restart runs them; interrupted-item-boot.test.ts has server.ts's own part.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { splItem, splRecord, timelineItem, timelineRecord } from "./fixtures/history-records.js";
import { makeLive, readForState } from "./fixtures/live-dto.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import type { PcoLiveDTO, PlanItemDTO, ServiceTimeline } from "../types/stage.js";

tempDataDir("stage-interrupted-", { home: true });
const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });

const { interruptedEnd, interruptedRun, plannedBetween } = await import("./interrupted-item.js");
const { reconcileOpenRecords } = await import("./reconcile-records.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");
const { splHistoryStore } = await import("./spl-history-store.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { splRecorder } = await import("./spl-recorder.js");
const { stageController } = await import("./stage-controller.js");
const { pcoServicesApi } = await import("./pco-services-api.js");
const { sampleArchive } = await import("./archive/sample-archive.js");
const { readArchiveRows } = await import("./archive/archive-rows.js");
const { serviceDirPath } = await import("./archive/archive-paths.js");
const { rebuildTimelineRecord } = await import("./archive/rebuild.js");

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse("2026-11-08T15:00:00.000Z");
/** Songs went live here, was last seen live at SEEN, and the server came back at BACK. */
const SONGS = T0 + 10 * MIN;
const SEEN = T0 + 15 * MIN;
const BACK = T0 + 22 * MIN;
const PLAN = ["Welcome", "Songs", "SERVICE", "Message", "Response"].map((title) => ({
  id: title.toLowerCase(),
  title,
  itemType: title === "SERVICE" ? "header" : "item",
})) as PlanItemDTO[];

describe("interruptedEnd", () => {
  const run = { itemId: "songs", startedAt: iso(SONGS), endedAt: iso(SONGS), endEstimated: true as const };
  const at = (liveStartAt: string | null, over = {}) => interruptedEnd(run, { liveStartAt, followed: true, lastSeenAt: iso(SEEN), nowMs: BACK, ...over });
  const guess = { iso: iso(SEEN), estimated: true, measured: true };

  it("is the next item's start, when that can be believed", () => {
    assert.deepEqual(at(iso(SEEN + MIN)), { iso: iso(SEEN + MIN), estimated: false, measured: true });
    assert.deepEqual(at(iso(SEEN - MIN)), { iso: iso(SEEN - MIN), estimated: false, measured: true }, "seen live by a reading that was already old");
  });

  for (const [what, start] of [
    ["none", null],
    ["one that cannot be read", "soon"],
    ["one before this item's own", iso(SONGS - MIN)],
    ["one that is this item's own", iso(SONGS)],
    ["one after now", iso(BACK + 1)],
  ] as const) {
    it(`is the last moment it was seen live, an estimate, with a next start that is ${what}`, () => assert.deepEqual(at(start), guess));
  }

  it("is an estimate when the next item did not follow directly, never past the next start", () => {
    assert.deepEqual(at(iso(SEEN + MIN), { followed: false }), guess);
    assert.equal(at(iso(SEEN - MIN), { followed: false }).iso, iso(SEEN - MIN));
  });

  it("is never before its own start, with a clock that is behind it", () => {
    assert.deepEqual(at(iso(SEEN + MIN), { nowMs: SONGS - 20 * MIN }), guess);
    assert.deepEqual(at(null, { nowMs: SONGS - 20 * MIN, lastSeenAt: undefined }), { iso: iso(SONGS), estimated: true, measured: false });
  });

  it("gives no length to an item never seen live after its start", () => {
    assert.deepEqual(at(null, { lastSeenAt: undefined }), { iso: iso(SONGS), estimated: true, measured: false });
  });
});

describe("interruptedRun", () => {
  const ended = { itemId: "a", startedAt: iso(T0), endedAt: iso(SONGS) };
  const guessed = { itemId: "b", startedAt: iso(SONGS), endedAt: iso(SEEN), endEstimated: true as const };
  it("is the open run, or the one closed on an estimate when nothing is later", () => {
    assert.equal(interruptedRun([ended, { ...guessed, endedAt: null }])?.itemId, "b");
    assert.equal(interruptedRun([ended, guessed])?.itemId, "b");
  });
  it("is nobody when the last item had ended, or a later one ran", () => {
    assert.equal(interruptedRun([ended]), null);
    assert.equal(interruptedRun([guessed, { itemId: "c", startedAt: iso(SEEN + MIN), endedAt: iso(BACK) }]), null);
    assert.equal(interruptedRun([]), null);
  });
});

it("plannedBetween names what lies between, headers left out", () => {
  assert.deepEqual(plannedBetween(PLAN, "songs", "message"), []);
  assert.deepEqual(plannedBetween(PLAN, "songs", "response"), ["Message"]);
  assert.deepEqual(plannedBetween(PLAN, "message", "welcome"), [], "a step back passes over nothing");
  assert.deepEqual(plannedBetween(PLAN, "gone", "response"), []);
});

describe("a restart with an item on air", () => {
  let n = 0;
  let planId = "";
  let heard: ReturnType<typeof recordConsole>;
  const key = () => `75953:${planId}:occ-a`;
  const date = "2026-11-08";
  const when = () => ({ serviceKey: key(), serviceTypeId: "75953", planId, serviceDate: date, serviceTimeId: "occ-a", serviceTimeStartsAt: iso(T0), startedAt: iso(T0), endedAt: null, openingItemId: "welcome" });

  beforeEach((t) => {
    heard = recordConsole(t as TestContext);
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    mock.timers.setTime(T0);
    planId = `restart-${++n}`;
    (stageController as unknown as { getState(): unknown }).getState = () => ({ serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Restart", planSeriesTitle: null });
    mock.method(pcoServicesApi, "listPlanItems", async () => PLAN);
  });
  afterEach(() => {
    for (const rec of [serviceTimelineRecorder, splRecorder]) rec.forget(key());
    mock.timers.tick(61_000);
    mock.timers.reset();
    mock.restoreAll();
  });

  /** What the stopped server left on disk: Welcome ended, Songs on air. */
  async function left(lastSeenLiveAt: string | undefined = iso(SEEN)) {
    const seen = lastSeenLiveAt ? { lastSeenLiveAt } : {};
    await serviceTimelineStore.upsert(
      timelineRecord({
        ...when(),
        ...seen,
        items: [
          timelineItem({ itemId: "welcome", title: "Welcome", sequence: 0, plannedLengthSec: 600, startedAt: iso(T0), endedAt: iso(SONGS), actualDurationSec: 600 }),
          timelineItem({ itemId: "songs", title: "Songs", sequence: 1, plannedLengthSec: 300, startedAt: iso(SONGS), endedAt: null, actualDurationSec: null }),
        ],
      }),
    );
    await splHistoryStore.upsert(
      splRecord({
        ...when(),
        ...seen,
        items: [
          splItem({ itemId: "welcome", title: "Welcome", sequence: 0, startedAt: iso(T0), endedAt: iso(SONGS) }),
          splItem({ itemId: "songs", title: "Songs", sequence: 1, startedAt: iso(SONGS), endedAt: null }),
        ],
      }),
    );
  }
  async function tick(atMs: number, itemId: string, liveStartAt: string | null, over: Partial<PcoLiveDTO> = {}) {
    mock.timers.setTime(atMs);
    const title = PLAN.find((p) => p.id === itemId)!.title;
    const live = makeLive({ mode: "item", currentItemId: itemId, label: title, itemType: "item", lengthSec: 300, liveStartAt, serverNow: iso(atMs), currentItemTitle: title, serviceTimeId: "occ-a", serviceTimeStartsAt: iso(T0), ...over });
    for (const rec of [splRecorder, serviceTimelineRecorder]) await rec.onLiveTick(live, readForState(stageController.getState()));
  }
  const back = async (itemId: string, liveStartAt: string | null, atMs = BACK) => {
    mock.timers.setTime(atMs);
    await reconcileOpenRecords();
    await tick(atMs, itemId, liveStartAt);
  };
  const timeline = () => serviceTimelineRecorder.getCurrent()!;
  const ends = (rec: { items: { itemId: string; endedAt: string | null; endEstimated?: true }[] }) => rec.items.map((i) => [i.itemId, i.endedAt, ...(i.endEstimated ? ["estimate"] : [])]);
  const said = () => heard.matching("went off air while this server was not recording");

  it("ends it when the next one started, in both records", async () => {
    await left();
    await back("message", iso(SEEN + MIN));
    const want = [["welcome", iso(SONGS)], ["songs", iso(SEEN + MIN)], ["message", null]];
    assert.deepEqual(ends(timeline()), want);
    assert.deepEqual(ends(splRecorder.getCurrent()!), want);
    assert.equal(timeline().items[1]!.actualDurationSec, 6 * 60);
    assert.equal(said().length, 2);
    assert.doesNotMatch(said().join(), /ESTIMATE/);
  });

  it("ends it when it was last seen, says it is an estimate, and names what was missed", async () => {
    await left();
    await back("response", iso(SEEN + 5 * MIN));
    assert.deepEqual(ends(timeline()), [["welcome", iso(SONGS)], ["songs", iso(SEEN), "estimate"], ["response", null]]);
    assert.equal(timeline().items[1]!.actualDurationSec, 5 * 60);
    assert.match(said()[0]!, /"Songs" .* an ESTIMATE: the last moment this server saw it live; planned between the two, and not recorded if they ran: "Message"$/);
  });

  for (const [what, idle] of [
    ["nothing live", { mode: "none", currentItemId: null }],
    ["the service parked past its end", { serviceEnded: true }],
  ] as const) {
    for (const [next, title] of [["message", "the next item"], ["welcome", "the first item again"]] as const) {
      it(`ends it when it was last seen when the server came back to ${what}, then ${title}`, async () => {
        await left();
        mock.timers.setTime(BACK);
        await reconcileOpenRecords();
        await tick(BACK, "response", iso(BACK), idle);
        assert.equal(serviceTimelineRecorder.getCurrent(), null, "the idle reading opened no record");
        await back(next, iso(BACK + 40 * MIN), BACK + 40 * MIN);
        const want = ["songs", iso(SEEN), "estimate"];
        assert.deepEqual(ends(timeline())[1], want);
        assert.deepEqual(ends(splRecorder.getCurrent()!)[1], want);
        assert.equal(timeline().items[1]!.actualDurationSec, 5 * 60);
        assert.match(said()[0]!, /"Songs" .* an ESTIMATE/);
      });
    }
  }

  it("keeps the length it had when the server comes back with its clock behind", async () => {
    await left();
    await back("message", iso(SEEN + MIN), SONGS - 5 * MIN);
    assert.deepEqual(ends(timeline())[1], ["songs", iso(SEEN), "estimate"]);
    assert.equal(timeline().items[1]!.actualDurationSec, 5 * 60);
  });

  it("keeps the estimate through a second restart, and closes the item that was then on air", async () => {
    await left();
    await back("response", iso(SEEN + 5 * MIN));
    await serviceTimelineStore.upsert(timeline());
    for (const rec of [serviceTimelineRecorder, splRecorder]) rec.forget(key());
    await back("message", iso(BACK + 4 * MIN), BACK + 6 * MIN);
    assert.deepEqual(ends(timeline()), [["welcome", iso(SONGS)], ["songs", iso(SEEN), "estimate"], ["response", iso(BACK + 4 * MIN)], ["message", null]]);
  });

  it("gives no length when nothing saw it live after its start", async () => {
    await left(""); // a record from a version that did not keep it
    await back("message", null);
    const songs = timeline().items[1]!;
    assert.deepEqual([songs.endedAt, songs.actualDurationSec, songs.endEstimated], [iso(SONGS), null, true]);
    assert.match(said().join("\n"), /"Songs" .* has no length: this server never saw it live after it started/);
  });

  for (const [what, start, atMs] of [
    ["", iso(SONGS), BACK],
    [" after an hour", iso(SONGS), BACK + 60 * MIN],
    [" after an hour, with no start time from Planning Center", null, BACK + 60 * MIN],
  ] as const) {
    it(`leaves the record as it was when the same item is still on air${what}`, async () => {
      await left();
      const was = (await serviceTimelineStore.get(key()))!;
      const wasSpl = (await splHistoryStore.get(key()))!;
      await back("songs", start, atMs);
      assert.deepEqual({ ...timeline(), lastSeenLiveAt: was.lastSeenLiveAt }, was);
      assert.deepEqual(ends(splRecorder.getCurrent()!), ends(wasSpl));
      assert.deepEqual(said(), []);
    });
  }

  it("goes on recording when the plan cannot be read, and says so", async () => {
    await left();
    mock.method(pcoServicesApi, "listPlanItems", async () => Promise.reject(new Error("down")));
    await back("message", iso(SEEN + MIN));
    assert.deepEqual(ends(timeline()).slice(1), [["songs", iso(SEEN + MIN)], ["message", null]]);
    assert.match(said()[0]!, /the plan could not be read, so any item that came and went meanwhile is not named$/);
  });

  it("rebuilds from the raw rows to the same ends", async () => {
    await tick(T0, "welcome", iso(T0));
    await tick(SONGS, "songs", iso(SONGS));
    await tick(SEEN, "songs", iso(SONGS));
    for (const rec of [serviceTimelineRecorder, splRecorder]) {
      await rec.saveOnExit();
      rec.forget(key());
    }
    await back("response", iso(SEEN + 5 * MIN));
    const recorded = timeline();
    await sampleArchive.flush();
    const rebuilt = rebuildTimelineRecord(recorded, (await readArchiveRows(serviceDirPath(key(), date), "events"))!);
    const shape = (tl: ServiceTimeline) => tl.items.map((i) => [i.itemId, i.startedAt, i.endedAt, i.actualDurationSec, i.endEstimated]);
    assert.deepEqual(shape(rebuilt), shape(recorded));
  });

  it("saves the time a service was last seen about once a minute", async () => {
    const saved: (string | undefined)[] = [];
    mock.method(serviceTimelineStore, "upsert", async (r: ServiceTimeline) => void saved.push(r.lastSeenLiveAt));
    for (const s of [0, 30, 65, 100]) {
      await tick(T0 + s * 1_000, "welcome", iso(T0));
      mock.timers.tick(5_000);
    }
    assert.deepEqual(saved, [iso(T0), iso(T0 + 65_000)]);
  });
});
