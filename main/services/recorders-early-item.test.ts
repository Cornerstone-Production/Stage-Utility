// An item that goes live early for the next service does not reopen the one
// that ended.
//
// Planning Center rolls its live occurrence on to the 11am once the 9am is over.
// The recorders hold the 9am's record through that roll while the 11am is more
// than ten minutes away, because a service running long rolls the same way and
// must not be split mid-overrun. That hold also caught a service that had
// ENDED: the 9am closed, and an item put live half an hour before the 11am (a
// walk-in loop, a slide check) reopened the 9am's records and was filed there.
//
// A closed record is still held for the service it closed on: a brief mode drop
// mid-service, or the airing that was on air when it closed coming back. A new
// airing after the service ended, with the service gap passed, belongs to the
// next one.
//
// Driven through the three real recorders' onLiveTick, in live-poller.ts order,
// with the occurrence start times Planning Center reports.

import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach, mock, type TestContext } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { PcoLiveDTO } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { readForState } from "./fixtures/live-dto.js";

const TMP = tempDataDir("stage-early-item-", { home: true });

const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });

const { stageController } = await import("./stage-controller.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { splRecorder } = await import("./spl-recorder.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

type Rec = { serviceKey: string; endedAt: string | null };
type Held = {
  current: Rec | null;
  currentKey: string | null;
  lastLiveAt: number;
  stoppedAt: number;
  splitOnRamp: unknown;
  lastAiring: unknown;
  inheritedAiring: unknown;
  forget(key: string): boolean;
  getRecord(key: string): Promise<Rec | null>;
};
const RECORDERS: [string, Held][] = [
  ["spl-recorder", splRecorder as unknown as Held],
  ["attendance-recorder", attendanceRecorder as unknown as Held],
  ["service-timeline-recorder", serviceTimelineRecorder as unknown as Held],
];

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** 9am Chicago. */
const NINE = Date.parse("2026-11-08T15:00:00.000Z");
const ELEVEN = NINE + 120 * MIN;
const START = new Map([
  ["occ-a", NINE],
  ["occ-b", ELEVEN],
  // A third service time, half an hour after the 11am.
  ["occ-c", ELEVEN + 30 * MIN],
]);

async function tickNoItem(atMs: number, occ: string) {
  mock.timers.setTime(atMs);
  const live = {
    mode: "preservice",
    currentItemId: null,
    label: null,
    itemType: null,
    lengthSec: null,
    liveStartAt: null,
    targetAt: null,
    serverNow: iso(atMs),
    currentItemTitle: null,
    nextItemTitle: null,
    serviceTimeId: occ,
    serviceTimeStartsAt: START.has(occ) ? iso(START.get(occ)!) : null,
  } as PcoLiveDTO;
  await splRecorder.onLiveTick(live, readForState(stageController.getState()));
  await attendanceRecorder.onLiveTick(live, readForState(stageController.getState()));
  await serviceTimelineRecorder.onLiveTick(live, readForState(stageController.getState()));
}

async function tick(atMs: number, occ: string, itemId: string, opts: { since?: number; serviceEnded?: boolean } = {}) {
  mock.timers.setTime(atMs);
  const live: PcoLiveDTO = {
    mode: "item",
    currentItemId: itemId,
    label: itemId,
    itemType: "item",
    lengthSec: null,
    liveStartAt: iso(opts.since ?? atMs),
    targetAt: null,
    serverNow: iso(atMs),
    currentItemTitle: itemId,
    nextItemTitle: null,
    serviceTimeId: occ,
    serviceTimeStartsAt: START.has(occ) ? iso(START.get(occ)!) : null,
    serviceEnded: opts.serviceEnded ?? false,
    beforeServiceStart: false,
  };
  await splRecorder.onLiveTick(live, readForState(stageController.getState()));
  await attendanceRecorder.onLiveTick(live, readForState(stageController.getState()));
  await serviceTimelineRecorder.onLiveTick(live, readForState(stageController.getState()));
}

/** Planning Center on one airing from `fromMs` until `toMs`, polled every two
 *  minutes as a running service is: the recorders' gap counts from these. */
async function airs(fromMs: number, toMs: number, occ: (atMs: number) => string, itemId: string) {
  for (let at = fromMs; at <= toMs; at += 2 * MIN) await tick(at, occ(at), itemId, { since: fromMs });
}
/** The live occurrence: the 9am until its planned hour is up, then the 11am. */
const rolling = (atMs: number) => (atMs < NINE + 60 * MIN ? "occ-a" : "occ-b");

describe("after a service ends, before the next one", () => {
  let planId = "";
  let n = 0;
  let lines: string[] = [];
  const keyFor = (occ: string) => `75953:${planId}:${occ}`;

  beforeEach((t) => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    lines = captureConsole(t as TestContext, "log", "warn", "error");
    planId = `early-${++n}`;
    (stageController as unknown as { getState(): unknown }).getState = () => ({
      serviceTypeId: "75953",
      serviceTypeName: "Service",
      planId,
      planTitle: "Early",
      planSeriesTitle: null,
    });
    for (const [, rec] of RECORDERS) {
      rec.current = null;
      rec.currentKey = null;
      rec.lastLiveAt = 0;
      rec.stoppedAt = 0;
      rec.splitOnRamp = null;
      // A previous test's airing would count as already on air here.
      rec.lastAiring = null;
      rec.inheritedAiring = null;
    }
  });

  afterEach(() => {
    for (const [, rec] of RECORDERS) {
      for (const occ of ["occ-a", "occ-b", "occ-c"]) rec.forget(keyFor(occ));
      rec.current = null;
      rec.currentKey = null;
    }
    mock.timers.tick(61_000);
    mock.timers.reset();
  });

  it("files an item put live long before the next service under the next service", async () => {
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 30 * MIN, rolling, "song");
    await airs(NINE + 32 * MIN, NINE + 68 * MIN, rolling, "message");
    const end = NINE + 70 * MIN;
    // The 9am reaches SERVICE END; Planning Center has rolled on to the 11am.
    await tick(end, "occ-b", "dismissal", { serviceEnded: true });
    await tickNoItem(end + 5 * MIN, "occ-b");
    // Forty minutes before the 11am, somebody puts the walk-in loop up.
    await tick(ELEVEN - 40 * MIN, "occ-b", "walk-in");

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-b"), `${name}: the early item reopened the service that ended`);
      const first = await rec.getRecord(keyFor("occ-a"));
      assert.equal(first?.endedAt, iso(end), `${name}: the 9am's record was reopened`);
    }
    assert.ok(
      lines.some((l) => l.includes("[service-recorder]") && l.includes("walk-in") && l.includes(keyFor("occ-a"))),
      `no [service-recorder] line says why the early item opened a new record:\n${lines.join("\n")}`,
    );
  });

  it("files it under the next service when the last one ended on a mode drop", async () => {
    // No SERVICE END: Planning Center just left item mode. Attendance is then
    // on the 11am's arrival ramp and still holds the 9am's record open, so the
    // three recorders agree only if the decision is about the service, not the
    // record.
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 30 * MIN, rolling, "song");
    await airs(NINE + 32 * MIN, NINE + 68 * MIN, rolling, "message");
    await tickNoItem(NINE + 70 * MIN, "occ-b");
    await tick(ELEVEN - 40 * MIN, "occ-b", "walk-in");

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-b"), `${name}: the early item went to the service that ended`);
      assert.ok((await rec.getRecord(keyFor("occ-a")))?.endedAt, `${name}: the 9am's record is open`);
    }
  });

  it("closes attendance at the drop, and gives the next service its own arrival ramp, once the gap has passed", async () => {
    // No SERVICE END: Planning Center left item mode fifty minutes before the
    // 11am, inside its arrival-ramp window. Attendance has no item to go on and
    // held the 9am open on the ramp until ten minutes before the 11am.
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 30 * MIN, rolling, "song");
    await airs(NINE + 32 * MIN, NINE + 68 * MIN, rolling, "message");
    const drop = NINE + 70 * MIN;
    for (let at = drop; at <= NINE + 84 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");

    const att = RECORDERS[1]![1];
    assert.equal(att.current?.serviceKey, keyFor("occ-b"), "the 11am's arrivals are still being added to the 9am");
    assert.equal((await att.getRecord(keyFor("occ-a")))?.endedAt, iso(drop), "the 9am did not end when Planning Center left it");

    // A new airing after that is the 11am's, for all three.
    await tick(NINE + 86 * MIN, "occ-b", "walk-in");
    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-b"), `${name}: the walk-in went back to the 9am`);
    }
  });

  it("gives the next service the arrivals counted after the stop, before the split", async (t) => {
    // Attendance holds the stopped 9am for the service gap in case it comes
    // back; the arrival-ramp counts taken in that window are the 11am's.
    let raw = 1000;
    const { sensourceService } = await import("./sensource-service.js");
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: raw, occupancy: 200 } }));
    const pushed: { serviceKey: string; samples: { t: string }[] }[] = [];
    let collecting = true;
    const { addBroadcastListener } = await import("./broadcaster.js");
    addBroadcastListener((channel, payload) => {
      if (collecting && channel === "attendance:history") pushed.push(structuredClone(payload) as (typeof pushed)[number]);
    });
    t.after(() => {
      collecting = false;
    });
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 30 * MIN, rolling, "song");
    await airs(NINE + 32 * MIN, NINE + 68 * MIN, rolling, "message");
    const drop = NINE + 70 * MIN;
    for (let at = drop; at <= NINE + 84 * MIN; at += 2 * MIN) {
      raw += 10; // people arriving for the 11am
      await tickNoItem(at, "occ-b");
    }

    const att = RECORDERS[1]![1] as unknown as { getRecord(k: string): Promise<{ samples: { t: string; attendance: number; phase?: string }[]; attendanceBaseline: number | null } | null> };
    // From the file, not the store's cached object: the stopped record is saved again without them.
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "attendance-history", `${keyFor("occ-a").replace(/[^A-Za-z0-9._-]+/g, "-")}.json`), "utf8")) as {
      samples: { t: string }[];
    };
    assert.deepEqual(onDisk.samples.filter((x) => Date.parse(x.t) >= drop).map((x) => x.t), [], "the 9am's file still holds the 11am's arrivals");
    const lastNine = pushed.filter((p) => p.serviceKey === keyFor("occ-a")).at(-1);
    assert.deepEqual(lastNine?.samples.filter((x) => Date.parse(x.t) >= drop).map((x) => x.t), [], "History was last shown the 9am with the 11am's arrivals");
    const nine = await att.getRecord(keyFor("occ-a"));
    const eleven = await att.getRecord(keyFor("occ-b"));
    assert.deepEqual(nine?.samples.filter((x) => Date.parse(x.t) >= drop).map((x) => x.t), [], "the 11am's arrivals are in the 9am");
    const ramp = eleven?.samples.filter((x) => x.phase === "pre") ?? [];
    assert.equal(ramp[0]?.t, iso(drop), "the arrivals counted after the stop are missing from the 11am");
    // Counted from the 11am's own first count, as its other samples are.
    assert.equal(ramp[0]?.attendance, 0);
    assert.ok(ramp.every((x, i) => i === 0 || x.attendance >= ramp[i - 1]!.attendance), JSON.stringify(ramp));
  });

  it("does not hold or publish the stopped record when History deletes it during its second save", async (t) => {
    const { sensourceService } = await import("./sensource-service.js");
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: 1000, occupancy: 200 } }));
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 68 * MIN, rolling, "song");
    for (let at = NINE + 70 * MIN; at <= NINE + 76 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    const { attendanceStore } = await import("./attendance-store.js");
    const realUpsert = attendanceStore.upsert.bind(attendanceStore);
    let saves = 0;
    t.mock.method(attendanceStore, "upsert", async (rec: { serviceKey: string }) => {
      if (rec.serviceKey === keyFor("occ-a") && ++saves === 2) {
        attendanceRecorder.forget(rec.serviceKey); // the operator's delete lands mid-save
        throw new Error("disk full");
      }
      return realUpsert(rec as never);
    });
    const pushes: string[] = [];
    let collecting = true;
    const { addBroadcastListener } = await import("./broadcaster.js");
    addBroadcastListener((channel, payload) => {
      if (collecting && channel === "attendance:history") pushes.push((payload as { serviceKey: string }).serviceKey);
    });
    t.after(() => {
      collecting = false;
    });
    await tickNoItem(NINE + 78 * MIN, "occ-b"); // the split, ten minutes after it last ran

    assert.equal(saves, 2, `the stopped record was not saved again (${saves}) ${JSON.stringify(pushes)}`);
    assert.equal(attendanceRecorder.isHolding(keyFor("occ-a")), false, "a deleted record is held to be written back");
    assert.equal(pushes.filter((k) => k === keyFor("occ-a")).length, 1, "the deleted record was published again");
  });

  it("moves only arrival counts from the stop on, re-based on the incoming record's own baseline", () => {
    type Sample = { t: string; attendance: number; occupancy: number; phase?: "pre" | "post" };
    type Att = { serviceKey: string; samples: Sample[]; attendanceBaseline: number | null };
    const stop = NINE + 70 * MIN;
    const at = (m: number, attendance: number, phase?: "pre" | "post"): Sample => ({ t: iso(NINE + m * MIN), attendance, occupancy: 100, ...(phase ? { phase } : {}) });
    const from: Att = { serviceKey: "a", attendanceBaseline: 100, samples: [at(-20, 5, "pre"), at(30, 300), at(70, 310, "pre"), at(72, 320, "post"), at(74, 330, "pre")] };
    const into: Att = { serviceKey: "b", attendanceBaseline: 400, samples: [at(90, 50)] };
    const moved = (attendanceRecorder as unknown as { takeAfterStop(f: Att, i: Att, s: string): boolean }).takeAfterStop(from, into, iso(stop));

    assert.equal(moved, true);
    assert.deepEqual(from.samples.map((x) => x.t), [at(-20, 0).t, at(30, 0).t, at(72, 0).t], "its own ramp or its taper moved");
    assert.equal(into.attendanceBaseline, 400, "the incoming record's own baseline was replaced");
    assert.deepEqual(into.samples.map((x) => [x.t, x.attendance]), [[at(70, 0).t, 10], [at(74, 0).t, 30], [at(90, 0).t, 50]]);
  });

  it("still holds attendance on the ramp through a brief mode drop mid-overrun", async () => {
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 80 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 82 * MIN, "occ-b", "response");

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: a lull mid-overrun split the record`);
      assert.equal(rec.current?.endedAt, null, `${name}: the record is open again`);
    }
  });

  it("takes attendance back to the service when the airing it stopped on returns after the ramp split", async (t) => {
    // Mid-overrun, Planning Center leaves item mode for twelve minutes inside
    // the 11am's arrival window, then comes back on the same airing. The item
    // recorders hold it for the 9am; attendance had split onto the 11am's ramp.
    const { sensourceService } = await import("./sensource-service.js");
    const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN; // ten people a minute, all morning
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
    const pushes: { serviceKey: string; samples?: unknown[] }[] = [];
    let collecting = true;
    const { addBroadcastListener } = await import("./broadcaster.js");
    addBroadcastListener((channel, payload) => {
      if (collecting && channel === "attendance:history") pushes.push(structuredClone(payload) as (typeof pushes)[number]);
    });
    t.after(() => {
      collecting = false;
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: the returning airing went to the next service`);
      assert.equal(rec.current?.endedAt, null, `${name}: the record is open again`);
    }
    // The lull's counts are the 9am's again, counted from the 9am's own first count.
    type Counts = { samples: { t: string; attendance: number; phase?: string }[] };
    const nine = RECORDERS[1]![1].current as unknown as Counts;
    assert.ok(nine.samples.some((x) => Date.parse(x.t) >= NINE + 76 * MIN && x.phase === "pre"), "the lull's counts are missing from the 9am");
    const wrong = nine.samples.filter((x) => x.attendance !== rawAt(Date.parse(x.t)) - rawAt(NINE));
    assert.deepEqual(wrong, [], "the counts that came back are not counted from the 9am's own first count");
    // The ramp record the split made held nothing else: gone, and never shown empty.
    assert.equal(await RECORDERS[1]![1].getRecord(keyFor("occ-b")), null, "an emptied ramp record was kept");
    assert.deepEqual(pushes.filter((p) => p.serviceKey === keyFor("occ-b") && (p.samples?.length ?? 0) === 0), [], "History was shown an empty 11am");
    // /log says the counts went back, not that the 11am stopped.
    assert.ok(lines.some((l) => l.includes("[attendance-recorder]") && l.includes(`went back to it from ${keyFor("occ-b")}`)), lines.join("\n"));
    assert.ok(!lines.some((l) => l.includes(`after ${keyFor("occ-b")} stopped`)), lines.join("\n"));
  });

  // A record joined without aligning (attendanceUnaligned: an archive import or
  // a History merge) holds samples in more than one frame. Counts still move
  // INTO one, by its own baseline: that is the frame this box's counts are in,
  // and the live sampler writes the next reading there by it anyway, so
  // declining would only leave a hole in its ramp. They never move OUT of one:
  // going back moves every arrival count it holds, and its baseline does not
  // describe another machine's.
  it("moves the arrivals into an unaligned next-service record by its baseline, and none back out of it", async (t) => {
    let raw = 1000;
    const { sensourceService } = await import("./sensource-service.js");
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: raw, occupancy: 200 } }));
    const { attendanceStore } = await import("./attendance-store.js");
    const imported = [
      { t: iso(NINE + 65 * MIN), attendance: 4, occupancy: 150, phase: "pre" as const },
      { t: iso(NINE + 66 * MIN), attendance: 9, occupancy: 155, phase: "pre" as const },
    ];
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 65 * MIN), endedAt: iso(NINE + 66 * MIN),
      serviceStartedAt: null, samples: structuredClone(imported), attendanceBaseline: 900, attendanceUnaligned: true, totalAttendance: 0,
      peakAttendance: 0, peakOccupancy: 0, minOccupancy: null, lastAttendance: 9, lastOccupancy: 155,
    });
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 30 * MIN, rolling, "song");
    const messageLive = NINE + 32 * MIN;
    await airs(messageLive, NINE + 68 * MIN, rolling, "message");
    const drop = NINE + 70 * MIN;
    for (let at = drop; at <= NINE + 84 * MIN; at += 2 * MIN) {
      raw += 10;
      await tickNoItem(at, "occ-b");
    }

    type Counts = { serviceKey: string; samples: { t: string; attendance: number; phase?: string }[]; attendanceBaseline: number | null };
    const att = RECORDERS[1]![1];
    assert.equal(att.current?.serviceKey, keyFor("occ-b"), "the split did not happen");
    const nine = (await att.getRecord(keyFor("occ-a"))) as unknown as Counts;
    assert.deepEqual(nine.samples.filter((x) => Date.parse(x.t) >= drop).map((x) => x.t), [], "the arrivals stayed in the stopped 9am");
    const eleven = structuredClone(att.current as unknown as Counts);
    assert.equal(eleven.attendanceBaseline, 900, "the unaligned record's baseline was changed");
    assert.deepEqual(eleven.samples.slice(0, 2), imported, "the imported samples were changed");
    const arrivals = eleven.samples.filter((x) => Date.parse(x.t) >= drop);
    assert.equal(arrivals[0]?.t, iso(drop), "the arrivals counted after the stop are missing from the 11am");
    // Counted by its baseline (raw - 900), as the live sampler counts the readings after them.
    assert.deepEqual(arrivals.map((x) => x.attendance), [110, 120, 130, 140, 150, 160, 170, 180], "the arrivals are not counted by its baseline");

    // The 9am comes back on the item it stopped on: nothing leaves the unaligned 11am.
    await tick(NINE + 90 * MIN, "occ-b", "message", { since: messageLive });
    assert.equal(att.current?.serviceKey, keyFor("occ-a"), "did not go back");
    const back = att.current as unknown as Counts;
    assert.deepEqual(back.samples.filter((x) => Date.parse(x.t) >= drop && Date.parse(x.t) < NINE + 90 * MIN).map((x) => x.t), [], "counts moved out of a record no one baseline describes");
    const left = (await att.getRecord(keyFor("occ-b"))) as unknown as Counts & { endedAt: string | null; totalAttendance: number };
    assert.deepEqual(left.samples.map((x) => [x.t, x.attendance]), eleven.samples.map((x) => [x.t, x.attendance]), "the unaligned record's counts changed");
    assert.equal(left.attendanceBaseline, 900);
    // The lull's counts stayed, so the end and the day's total they set stay too.
    assert.deepEqual([left.endedAt, left.totalAttendance], [iso(NINE + 90 * MIN), 1080], "the unaligned record kept the lull's counts but not their end and day's total");
    assert.ok(
      lines.some((l) => l.includes("[attendance-recorder]") && l.includes(`left in ${keyFor("occ-b")}`) && l.includes(keyFor("occ-a")) && l.includes("without aligning")),
      lines.join("\n"),
    );
  });

  it("takes the lull's counts back into an unaligned stopped record, and the next service still starts from its own count", async (t) => {
    const { sensourceService } = await import("./sensource-service.js");
    const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
    const { attendanceStore } = await import("./attendance-store.js");
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    // Another machine's 9am is joined into this one unaligned while the ramp record is open.
    const stored = await attendanceStore.get(keyFor("occ-a"));
    assert.ok(stored, "the 9am was not saved at the split");
    await attendanceStore.upsert({ ...structuredClone(stored), attendanceUnaligned: true });

    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });

    type Counts = { serviceKey: string; samples: { t: string; attendance: number; phase?: string }[] };
    const nine = RECORDERS[1]![1].current as unknown as Counts;
    assert.equal(nine.serviceKey, keyFor("occ-a"), "did not go back");
    const lull = nine.samples.filter((x) => Date.parse(x.t) >= NINE + 76 * MIN && x.phase === "pre");
    assert.ok(lull.length > 0, "the lull's counts did not go back to the 9am");
    assert.deepEqual(lull.filter((x) => x.attendance !== rawAt(Date.parse(x.t)) - rawAt(NINE)), [], "not counted from the 9am's own baseline");
    assert.equal(await RECORDERS[1]![1].getRecord(keyFor("occ-b")), null, "the emptied ramp record was kept");

    // The 11am begins with its opening item, from its own first count.
    await tick(NINE + 112 * MIN, "occ-b", "welcome");
    const eleven = RECORDERS[1]![1].current as unknown as Counts;
    assert.equal(eleven.serviceKey, keyFor("occ-b"));
    assert.equal(eleven.samples.find((x) => Date.parse(x.t) >= NINE + 112 * MIN)?.attendance, 0, "the 11am counts the lull's arrivals again");
  });

  it("moves nothing out of a record that holds attendance joined without aligning", () => {
    type Sample = { t: string; attendance: number; occupancy: number; phase?: "pre" | "post" };
    type Att = { serviceKey: string; samples: Sample[]; attendanceBaseline: number | null; attendanceUnaligned?: true };
    const at = (m: number, attendance: number, phase?: "pre" | "post"): Sample => ({ t: iso(NINE + m * MIN), attendance, occupancy: 100, ...(phase ? { phase } : {}) });
    const from: Att = { serviceKey: "a", attendanceBaseline: 100, attendanceUnaligned: true, samples: [at(30, 300), at(74, 330, "pre")] };
    const into: Att = { serviceKey: "b", attendanceBaseline: null, samples: [] };
    const before = structuredClone({ from, into });
    const moved = (attendanceRecorder as unknown as { takeAfterStop(f: Att, i: Att, s: string): boolean }).takeAfterStop(from, into, iso(NINE + 70 * MIN));

    assert.equal(moved, false, "counts were moved out of a record no baseline describes");
    assert.deepEqual({ from, into }, before);
  });

  it("starts a resumed next-service record from its own count after a go-back emptied it", async (t) => {
    // The 11am's record was already there, empty (a split from earlier), so
    // going back empties it rather than removing it. When the 11am really
    // starts, its counts begin at its own first count, not the lull's.
    const { sensourceService } = await import("./sensource-service.js");
    const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
    const { attendanceStore } = await import("./attendance-store.js");
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 50 * MIN), endedAt: iso(NINE + 51 * MIN),
      serviceStartedAt: null, samples: [], attendanceBaseline: null, totalAttendance: 0, peakAttendance: 0, peakOccupancy: 0,
      minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });
    // Left as it was stored: neither closed at the 9am's stop nor at the go-back.
    const kept = (await RECORDERS[1]![1].getRecord(keyFor("occ-b"))) as unknown as { endedAt: string | null; totalAttendance: number } | null;
    assert.deepEqual([kept?.endedAt, kept?.totalAttendance], [iso(NINE + 51 * MIN), 0], "the record it left was not closed where it was before the split");

    // The 11am begins with its opening item.
    await tick(NINE + 112 * MIN, "occ-b", "welcome");
    const eleven = RECORDERS[1]![1].current as unknown as { serviceKey: string; samples: { t: string; attendance: number }[] };
    assert.equal(eleven.serviceKey, keyFor("occ-b"));
    assert.equal(eleven.samples.find((x) => Date.parse(x.t) >= NINE + 112 * MIN)?.attendance, 0, "the 11am counts the lull's arrivals again");
  });

  it("takes back only the lull's counts from a next-service record the split resumed, never the ones it already held", async (t) => {
    // The 11am's record was already there with arrival counts of its own (an
    // earlier ramp). The split resumes it, and going back must return only what
    // the 9am's lull put there: the counts taken since the 9am stopped.
    const { sensourceService } = await import("./sensource-service.js");
    const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
    const { attendanceStore } = await import("./attendance-store.js");
    const own = [
      { t: iso(NINE + 50 * MIN), attendance: 0, occupancy: 90, phase: "pre" as const },
      { t: iso(NINE + 51 * MIN), attendance: 6, occupancy: 95, phase: "pre" as const },
    ];
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 50 * MIN), endedAt: iso(NINE + 51 * MIN),
      serviceStartedAt: null, samples: structuredClone(own), attendanceBaseline: 1500, totalAttendance: 1506, peakAttendance: 0, peakOccupancy: 0,
      minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });

    type Counts = { serviceKey: string; samples: { t: string; attendance: number; phase?: string }[]; attendanceBaseline: number | null };
    const nine = RECORDERS[1]![1].current as unknown as Counts;
    assert.equal(nine.serviceKey, keyFor("occ-a"), "did not go back");
    assert.deepEqual(nine.samples.filter((x) => x.phase === "pre").filter((x) => Date.parse(x.t) < NINE + 76 * MIN).map((x) => x.t), [], "the 11am's own counts went to the 9am");
    const lull = nine.samples.filter((x) => x.phase === "pre");
    assert.ok(lull.length > 0, "the lull's counts did not go back to the 9am");
    assert.deepEqual(lull.filter((x) => x.attendance !== rawAt(Date.parse(x.t)) - rawAt(NINE)), [], "the lull's counts are not counted from the 9am's own first count");

    const kept = (await RECORDERS[1]![1].getRecord(keyFor("occ-b"))) as unknown as Counts | null;
    assert.ok(kept, "the 11am's record, which holds counts of its own, was removed");
    assert.deepEqual(kept.samples.map((x) => [x.t, x.attendance, x.phase]), own.map((x) => [x.t, x.attendance, x.phase]), "the 11am's own counts changed");
    assert.equal(kept.attendanceBaseline, 1500, "the 11am's baseline changed");
    assert.ok(
      lines.some((l) => l.includes("[attendance-recorder]") && l.includes(`2 arrival count(s) ${keyFor("occ-b")} held from before ${keyFor("occ-a")} was stopped stay there`)),
      lines.join("\n"),
    );
  });

  it("leaves a next-service record the split resumed with the end and day's total it had, once going back takes the lull's counts out", async (t) => {
    // The split reopened the 11am's record, and the lull's readings moved its
    // end and its day's total on. Going back says the lull was the 9am's, so
    // neither is the 11am's: it is left as it was before the split. Read from
    // the file and the last History push, which is what a page and a restart see.
    const { sensourceService } = await import("./sensource-service.js");
    const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
    const pushed: { serviceKey: string; endedAt: string | null; totalAttendance: number }[] = [];
    let collecting = true;
    const { addBroadcastListener } = await import("./broadcaster.js");
    addBroadcastListener((channel, payload) => {
      if (collecting && channel === "attendance:history") pushed.push(structuredClone(payload) as (typeof pushed)[number]);
    });
    t.after(() => {
      collecting = false;
    });
    const { attendanceStore } = await import("./attendance-store.js");
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 50 * MIN), endedAt: iso(NINE + 51 * MIN),
      serviceStartedAt: null, samples: [
        { t: iso(NINE + 50 * MIN), attendance: 0, occupancy: 90, phase: "pre" as const },
        { t: iso(NINE + 51 * MIN), attendance: 6, occupancy: 95, phase: "pre" as const },
      ], attendanceBaseline: 1500, totalAttendance: 1506, peakAttendance: 0, peakOccupancy: 0,
      minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    const reopened = RECORDERS[1]![1].current as unknown as { serviceKey: string; totalAttendance: number };
    assert.equal(reopened.serviceKey, keyFor("occ-b"), "precondition: the split did not resume the 11am");
    assert.ok(reopened.totalAttendance > 1506, "precondition: the lull did not move the 11am's day total on");
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-a"), "did not go back");

    const file = path.join(TMP, "attendance-history", `${keyFor("occ-b").replace(/[^A-Za-z0-9._-]+/g, "-")}.json`);
    const onDisk = JSON.parse(await fs.readFile(file, "utf8")) as { endedAt: string | null; totalAttendance: number };
    assert.deepEqual([onDisk.endedAt, onDisk.totalAttendance], [iso(NINE + 51 * MIN), 1506], "the 11am's file keeps the end or the day's total the lull gave it");
    const last = pushed.filter((p) => p.serviceKey === keyFor("occ-b")).at(-1);
    assert.deepEqual([last?.endedAt, last?.totalAttendance], [iso(NINE + 51 * MIN), 1506], "History was last shown the 11am with the end or the day's total the lull gave it");
  });

  it("leaves a next-service record the split resumed with the end it had when no count was taken in the lull", async (t) => {
    // People counting dropped for the lull: nothing moves back, but the split
    // still reopened the 11am, and going back closed it again at the go-back.
    const { sensourceService } = await import("./sensource-service.js");
    let counting = true;
    t.mock.method(sensourceService, "getLatest", () => (counting ? { connected: true, total: { attendance: 1000, occupancy: 200 } } : { connected: false, total: { attendance: null, occupancy: null } }));
    const pushed: { serviceKey: string; endedAt: string | null }[] = [];
    let collecting = true;
    const { addBroadcastListener } = await import("./broadcaster.js");
    addBroadcastListener((channel, payload) => {
      if (collecting && channel === "attendance:history") pushed.push(structuredClone(payload) as (typeof pushed)[number]);
    });
    t.after(() => {
      collecting = false;
    });
    const { attendanceStore } = await import("./attendance-store.js");
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 50 * MIN), endedAt: iso(NINE + 51 * MIN),
      serviceStartedAt: null, samples: [{ t: iso(NINE + 50 * MIN), attendance: 0, occupancy: 90, phase: "pre" as const }], attendanceBaseline: 1500,
      totalAttendance: 1500, peakAttendance: 0, peakOccupancy: 0, minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    counting = false;
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-b"), "precondition: the split did not resume the 11am");
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-a"), "did not go back");

    const file = path.join(TMP, "attendance-history", `${keyFor("occ-b").replace(/[^A-Za-z0-9._-]+/g, "-")}.json`);
    const onDisk = JSON.parse(await fs.readFile(file, "utf8")) as { endedAt: string | null; totalAttendance: number };
    assert.deepEqual([onDisk.endedAt, onDisk.totalAttendance], [iso(NINE + 51 * MIN), 1500], "the 11am was left closed at the go-back");
    const last = pushed.filter((p) => p.serviceKey === keyFor("occ-b")).at(-1);
    assert.equal(last?.endedAt, iso(NINE + 51 * MIN), "History was last shown the 11am closed at the go-back");
  });

  it("does not write a record stored open back open when going back restores it", () => {
    // A record left open on disk (the process stopped while it was being
    // written) has no end to put back: it keeps the one going back gave it.
    type Att = { serviceKey: string; endedAt: string | null; totalAttendance: number; samples: { t: string }[] };
    const restore = (attendanceRecorder as unknown as { restoreAfterGoBack(r: Att, b: Att, from: string): boolean }).restoreAfterGoBack.bind(attendanceRecorder);
    const record: Att = { serviceKey: "b", endedAt: iso(NINE + 90 * MIN), totalAttendance: 1880, samples: [{ t: iso(NINE + 50 * MIN) }] };
    const before: Att = { ...record, endedAt: null, totalAttendance: 1500 };
    assert.equal(restore(record, before, iso(NINE + 76 * MIN)), true);
    assert.deepEqual([record.endedAt, record.totalAttendance], [iso(NINE + 90 * MIN), 1500], "a record stored open was written back open");
  });

  // Planning Center rolls on to a third service time while the 11am's ramp
  // record holds the lull, so attendance splits again. That split is part of
  // the same lull: the airing that comes back is still the 9am's, and
  // attendance goes back to the 9am with the other two, whether either ramp
  // record was created by its split or resumed one already stored.
  for (const stored of [[], ["occ-c"], ["occ-b"]]) {
    it(`goes back to the stopped service, not the ramp record split again onto a later service time${stored.length ? ` (${stored[0]} stored)` : ""}`, async (t) => {
      const { sensourceService } = await import("./sensource-service.js");
      const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
      t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
      const own = [
        { t: iso(NINE + 50 * MIN), attendance: 0, occupancy: 90, phase: "pre" as const },
        { t: iso(NINE + 51 * MIN), attendance: 6, occupancy: 95, phase: "pre" as const },
      ];
      const { attendanceStore } = await import("./attendance-store.js");
      for (const occ of stored) {
        await attendanceStore.upsert({
          serviceKey: keyFor(occ), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
          serviceDate: "2026-11-08", serviceTimeId: occ, serviceTimeStartsAt: iso(START.get(occ)!), startedAt: iso(NINE + 50 * MIN),
          endedAt: iso(NINE + 51 * MIN), serviceStartedAt: null, samples: structuredClone(own), attendanceBaseline: 1500, totalAttendance: 1506,
          peakAttendance: 0, peakOccupancy: 0, minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
        });
      }
      await tick(NINE, "occ-a", "welcome");
      const songLive = NINE + 2 * MIN;
      await airs(songLive, NINE + 74 * MIN, rolling, "song");
      for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
      const second = NINE + 90 * MIN;
      for (let at = second; at <= NINE + 98 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-c");
      assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-c"), "precondition: attendance did not split onto the third service time");
      await tick(NINE + 100 * MIN, "occ-c", "song", { since: songLive });

      for (const [name, rec] of RECORDERS) assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: not back on the 9am`);
      type Counts = { samples: { t: string; attendance: number; phase?: string }[] };
      const nine = RECORDERS[1]![1].current as unknown as Counts;
      const back = nine.samples.filter((x) => x.phase === "pre" && Date.parse(x.t) >= NINE + 76 * MIN).map((x) => x.t);
      assert.deepEqual(back, [90, 92, 94, 96, 98].map((m) => iso(NINE + m * MIN)), "the counts the third service time's record took did not go back to the 9am, or the 11am's did");
      const third = (await RECORDERS[1]![1].getRecord(keyFor("occ-c"))) as unknown as Counts | null;
      if (stored.includes("occ-c")) assert.deepEqual(third?.samples.map((x) => [x.t, x.attendance]), own.map((x) => [x.t, x.attendance]), "the third service time's own counts changed");
      else assert.equal(third, null, "the emptied ramp record the second split made was kept");
      // The 11am's ramp record keeps what it took, and /log says so.
      const eleven = (await RECORDERS[1]![1].getRecord(keyFor("occ-b"))) as unknown as Counts | null;
      const lull = [76, 78, 80, 82, 84, 86, 88].map((m) => iso(NINE + m * MIN));
      assert.deepEqual(eleven?.samples.map((x) => x.t), [...(stored.includes("occ-b") ? own.map((x) => x.t) : []), ...lull], "the 11am's ramp record's counts moved");
      assert.ok(
        lines.some((l) => l.includes(`${keyFor("occ-b")} split off while ${keyFor("occ-a")} could still come back; if it does, the counts ${keyFor("occ-b")} took stay in it`)),
        lines.join("\n"),
      );
      assert.ok(lines.some((l) => l.includes(`came back on the airing ${keyFor("occ-a")} stopped on`)), lines.join("\n"));
      // The announcement of the second split names the service that stopped, not the 11am's ramp record.
      assert.ok(!lines.some((l) => l.includes(`the service in ${keyFor("occ-b")} stopped`)), lines.join("\n"));
      assert.ok(
        lines.some((l) => l.includes(`the service in ${keyFor("occ-a")} stopped`) && l.includes(`closing ${keyFor("occ-b")} and opening`)),
        lines.join("\n"),
      );
    });
  }

  it("says the lull's counts stay in the ramp record when the later service time starts while a go-back is armed", async (t) => {
    // Not a ramp split this time: the third service time is under ten minutes
    // away, so the record splits on the clock. The 11am's ramp record still
    // keeps what it took, and /log says so.
    const { sensourceService } = await import("./sensource-service.js");
    const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tickNoItem(START.get("occ-c")! - 5 * MIN, "occ-c");
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-c"), "precondition: attendance did not split onto the third service time");
    const eleven = (await RECORDERS[1]![1].getRecord(keyFor("occ-b"))) as unknown as { samples: { t: string }[] } | null;
    assert.deepEqual(eleven?.samples.map((x) => x.t), [76, 78, 80, 82, 84, 86, 88].map((m) => iso(NINE + m * MIN)), "the 11am's ramp record's counts moved");
    assert.ok(
      lines.some((l) => l.includes(`${keyFor("occ-b")} split off while ${keyFor("occ-a")} could still come back; if it does, the counts ${keyFor("occ-b")} took stay in it`)),
      lines.join("\n"),
    );
  });

  it("leaves a resumed ramp record split again with the end it had, when no count was taken in the lull", async (t) => {
    // People counting is down for the lull, so the 11am's stored record,
    // resumed by the split and then split off again onto a later service time,
    // took nothing: it keeps the end it was stored with.
    const { sensourceService } = await import("./sensource-service.js");
    let counting = true;
    t.mock.method(sensourceService, "getLatest", () => (counting ? { connected: true, total: { attendance: 1000, occupancy: 200 } } : { connected: false, total: { attendance: null, occupancy: null } }));
    const { attendanceStore } = await import("./attendance-store.js");
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 50 * MIN), endedAt: iso(NINE + 51 * MIN),
      serviceStartedAt: null, samples: [{ t: iso(NINE + 50 * MIN), attendance: 0, occupancy: 90, phase: "pre" as const }], attendanceBaseline: 1500,
      totalAttendance: 1500, peakAttendance: 0, peakOccupancy: 0, minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    counting = false;
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    for (let at = NINE + 90 * MIN; at <= NINE + 98 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-c");
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-c"), "precondition: attendance did not split onto the third service time");
    await tick(NINE + 100 * MIN, "occ-c", "song", { since: songLive });
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-a"), "did not go back");

    const file = path.join(TMP, "attendance-history", `${keyFor("occ-b").replace(/[^A-Za-z0-9._-]+/g, "-")}.json`);
    const onDisk = JSON.parse(await fs.readFile(file, "utf8")) as { endedAt: string | null; totalAttendance: number };
    assert.deepEqual([onDisk.endedAt, onDisk.totalAttendance], [iso(NINE + 51 * MIN), 1500], "the 11am was left closed at the second split");
  });

  it("does not restore a record deleted in History during the lull from its deleted copy", async (t) => {
    // People counting is down, so going back moves nothing and only the
    // restore could write. The 11am's stored record, resumed by the split, is
    // deleted in History; the next tick opens it again, new. Going back must
    // not write the deleted copy's end and total onto the new record.
    const { sensourceService } = await import("./sensource-service.js");
    let counting = true;
    t.mock.method(sensourceService, "getLatest", () => (counting ? { connected: true, total: { attendance: 1000, occupancy: 200 } } : { connected: false, total: { attendance: null, occupancy: null } }));
    const { attendanceStore } = await import("./attendance-store.js");
    await attendanceStore.upsert({
      serviceKey: keyFor("occ-b"), serviceTypeId: "75953", serviceTypeName: "Service", planId, planTitle: "Early", seriesTitle: null,
      serviceDate: "2026-11-08", serviceTimeId: "occ-b", serviceTimeStartsAt: iso(ELEVEN), startedAt: iso(NINE + 50 * MIN), endedAt: iso(NINE + 51 * MIN),
      serviceStartedAt: null, samples: [{ t: iso(NINE + 50 * MIN), attendance: 0, occupancy: 90, phase: "pre" as const }], attendanceBaseline: 1500,
      totalAttendance: 1500, peakAttendance: 0, peakOccupancy: 0, minOccupancy: null, lastAttendance: 0, lastOccupancy: 0,
    });
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    counting = false;
    for (let at = NINE + 76 * MIN; at <= NINE + 84 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-b"), "precondition: the split did not resume the 11am");
    // History refuses this delete while the ramp still ticks the record
    // (attendance-recorder-ramp.test.ts), so the delete's own steps are taken
    // here: the go-back's guard is for a forget() it did not see coming.
    const { deleteServiceRecords } = await import("./history-edit.js");
    await assert.rejects(deleteServiceRecords(keyFor("occ-b")), { name: "ServiceIsLiveError" });
    for (const [, r] of RECORDERS) r.forget(keyFor("occ-b"));
    await attendanceStore.delete(keyFor("occ-b"));
    for (let at = NINE + 86 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });
    assert.equal(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-a"), "did not go back");

    const reopened = (await RECORDERS[1]![1].getRecord(keyFor("occ-b"))) as unknown as { startedAt: string; endedAt: string | null; totalAttendance: number } | null;
    assert.ok(reopened, "precondition: the 11am was not opened again after the delete");
    assert.deepEqual([reopened.startedAt, reopened.endedAt], [iso(NINE + 86 * MIN), iso(NINE + 90 * MIN)], "the new record was given the deleted record's end");
    assert.equal(reopened.totalAttendance, 0, "the new record was given the deleted record's day total");
  });

  it("does not go back to a record deleted in History while it was being looked up", async (t) => {
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    const { attendanceStore } = await import("./attendance-store.js");
    const realGet = attendanceStore.get.bind(attendanceStore);
    let lookups = 0;
    t.mock.method(attendanceStore, "get", async (key: string) => {
      // The operator's delete lands during the first read, the go-back lookup.
      if (key === keyFor("occ-a") && lookups++ === 0) attendanceRecorder.forget(key);
      return realGet(key);
    });
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });

    assert.notEqual(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-a"), "went back to a record deleted in History");
  });

  it("does not go back to a record a History merge is working on", async () => {
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    // The go-back lands while a merge has the stopped service marked (history-edit's
    // merge marks both keys for as long as it runs).
    const { whileMerging } = await import("./service-recorder.js");
    await whileMerging([keyFor("occ-a")], () => tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive }));
    assert.notEqual(RECORDERS[1]![1].current?.serviceKey, keyFor("occ-a"), "went back to a record a merge was working on");
    assert.ok(lines.some((l) => l.includes(keyFor("occ-a")) && l.includes("read again on the next tick")), lines.join("\n"));
  });

  it("does not make up the stopped service's record when it is gone by the time it is resumed", async (t) => {
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    const { attendanceStore } = await import("./attendance-store.js");
    const realGet = attendanceStore.get.bind(attendanceStore);
    let reads = 0;
    t.mock.method(attendanceStore, "get", async (key: string) => {
      // There for the go-back lookup, gone by the read that resumes it.
      if (key === keyFor("occ-a") && reads++ > 0) return null;
      return realGet(key);
    });
    await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });

    const cur = RECORDERS[1]![1].current as unknown as { serviceKey: string; serviceTimeId: string | null } | null;
    assert.ok(!(cur?.serviceKey === keyFor("occ-a") && cur.serviceTimeId === "occ-b"), "made a 9am record carrying the 11am's occurrence");
  });

  it("splits with the item recorders when the airing that returns is the service's opening item", async () => {
    // The opener was on air when Planning Center dropped out, and the
    // occurrence rolled during the drop. The item recorders take the opener
    // going live in a hold as the next service starting.
    await airs(NINE, NINE + 58 * MIN, rolling, "welcome");
    for (let at = NINE + 60 * MIN; at <= NINE + 70 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 72 * MIN, "occ-b", "welcome", { since: NINE });

    const where = RECORDERS.map(([name, rec]) => `${name}=${rec.current?.serviceKey}`).join(" ");
    for (const [, rec] of RECORDERS) assert.equal(rec.current?.serviceKey, keyFor("occ-b"), where);
  });

  it("splits with the item recorders when the airing returns inside the next service's ten minutes", async () => {
    await tick(NINE, "occ-a", "welcome");
    const songLive = NINE + 2 * MIN;
    await airs(songLive, NINE + 74 * MIN, rolling, "song");
    for (let at = NINE + 76 * MIN; at <= NINE + 110 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
    await tick(NINE + 112 * MIN, "occ-b", "song", { since: songLive });

    const where = RECORDERS.map(([name, rec]) => `${name}=${rec.current?.serviceKey}`).join(" ");
    for (const [, rec] of RECORDERS) assert.equal(rec.current?.serviceKey, keyFor("occ-b"), where);
  });

  it("still resumes the closed record after a brief mode drop mid-service", async () => {
    // The 9am overran its planned end, so the live occurrence has rolled; a
    // mode drop closes the records and the operator comes back on the next item.
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 74 * MIN, rolling, "song");
    await airs(NINE + 75 * MIN, NINE + 77 * MIN, rolling, "message");
    await tickNoItem(NINE + 78 * MIN, "occ-b");
    await tick(NINE + 80 * MIN, "occ-b", "response");

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: a lull mid-service split the record`);
      assert.equal(rec.current?.endedAt, null, `${name}: the record is open again`);
    }
  });

  it("still resumes the closed record when the airing it closed on comes back", async () => {
    // Planning Center dropped out of item mode for a quarter of an hour, then
    // came back on the item that was on air: the same airing, the same service.
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 64 * MIN, rolling, "song");
    const messageLive = NINE + 65 * MIN;
    await airs(messageLive, NINE + 70 * MIN, rolling, "message");
    await tickNoItem(NINE + 71 * MIN, "occ-b");
    await tick(NINE + 86 * MIN, "occ-b", "message", { since: messageLive });

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: the airing the service closed on split it`);
      assert.equal(rec.current?.endedAt, null, `${name}: the record is open again`);
    }
  });

  // The ramp record a go-back empties is deleted, and a History page already
  // open would keep its row (with its samples) until reload unless told. Told
  // only once the delete has happened.
  describe("a ramp record a go-back empties", () => {
    /** The removal frames broadcast for the rest of this test, as "channel key". */
    async function collectRemovals(t: TestContext): Promise<string[]> {
      const removed: string[] = [];
      let collecting = true;
      const { addBroadcastListener } = await import("./broadcaster.js");
      addBroadcastListener((channel, payload) => {
        if (collecting && channel.endsWith(":removed")) removed.push(`${channel} ${(payload as { serviceKey: string }).serviceKey}`);
      });
      t.after(() => {
        collecting = false;
      });
      return removed;
    }

    async function goBack(t: TestContext): Promise<string[]> {
      const { sensourceService } = await import("./sensource-service.js");
      const rawAt = (ms: number) => 1000 + (10 * (ms - NINE)) / MIN;
      t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: rawAt(Date.now()), occupancy: 200 } }));
      const removed = await collectRemovals(t);
      await tick(NINE, "occ-a", "welcome");
      const songLive = NINE + 2 * MIN;
      await airs(songLive, NINE + 74 * MIN, rolling, "song");
      for (let at = NINE + 76 * MIN; at <= NINE + 88 * MIN; at += 2 * MIN) await tickNoItem(at, "occ-b");
      await tick(NINE + 90 * MIN, "occ-b", "song", { since: songLive });
      return removed;
    }

    it("tells an open History page it is gone", async (t) => {
      // attendance:history is hydrated: its last frame is replayed to a page
      // that opens later. That frame must be the service gone back to, never
      // the removed ramp record.
      const order: string[] = [];
      let collecting = true;
      const { addBroadcastListener } = await import("./broadcaster.js");
      addBroadcastListener((channel, payload) => {
        if (collecting && channel.startsWith("attendance:")) order.push(`${channel} ${(payload as { serviceKey: string }).serviceKey}`);
      });
      (t as TestContext).after(() => {
        collecting = false;
      });
      const removed = await goBack(t as TestContext);
      assert.equal(await RECORDERS[1]![1].getRecord(keyFor("occ-b")), null, "precondition: the emptied ramp record was removed");
      assert.deepEqual(removed, [`attendance:removed ${keyFor("occ-b")}`]);
      const afterRemoval = order.slice(order.indexOf(`attendance:removed ${keyFor("occ-b")}`) + 1);
      assert.equal(afterRemoval.at(-1), `attendance:history ${keyFor("occ-a")}`, `the last frame a late page is replayed is not the 9am: ${order.slice(-4).join(" | ")}`);
    });

    it("says nothing when the delete fails and the empty record is kept", async (t) => {
      const { attendanceStore } = await import("./attendance-store.js");
      t.mock.method(attendanceStore, "delete", async () => {
        throw new Error("disk full");
      });
      const removed = await goBack(t as TestContext);
      assert.ok(await RECORDERS[1]![1].getRecord(keyFor("occ-b")), "precondition: the failed delete kept the record");
      assert.deepEqual(removed, [], "a record still on disk was announced as gone");
    });

    it("says nothing for a record History already removed, which History announced", async (t) => {
      // Reached directly: no tick reaches dropEmptyRamp with the key already
      // forgotten (forget() on the open ramp record drops it first), so this is
      // the defensive branch, pinned.
      const removed = await collectRemovals(t as TestContext);
      const rec = attendanceRecorder as unknown as { forgotten: Set<string>; dropEmptyRamp(r: { serviceKey: string }): Promise<boolean> };
      rec.forgotten.add(keyFor("occ-b"));
      assert.equal(await rec.dropEmptyRamp({ serviceKey: keyFor("occ-b") }), true);
      assert.deepEqual(removed, []);
    });
  });
});

describe("silence is not an end", () => {
  let planId = "";
  let n = 0;
  const keyFor = (occ: string) => `75953:${planId}:${occ}`;

  beforeEach((t) => {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    captureConsole(t as TestContext, "log", "warn", "error");
    planId = `silent-${++n}`;
    (stageController as unknown as { getState(): unknown }).getState = () => ({
      serviceTypeId: "75953",
      serviceTypeName: "Service",
      planId,
      planTitle: "Silent",
      planSeriesTitle: null,
    });
    for (const [, rec] of RECORDERS) {
      rec.current = null;
      rec.currentKey = null;
      rec.lastLiveAt = 0;
      rec.stoppedAt = 0;
      rec.splitOnRamp = null;
      // A previous test's airing would count as already on air here.
      rec.lastAiring = null;
      rec.inheritedAiring = null;
    }
  });

  afterEach(() => {
    for (const [, rec] of RECORDERS) {
      for (const occ of ["occ-a", "occ-b"]) rec.forget(keyFor(occ));
      rec.current = null;
      rec.currentKey = null;
    }
    mock.timers.tick(61_000);
    mock.timers.reset();
  });

  it("holds the overrunning service through a Planning Center outage", async () => {
    // No ticks at all for a quarter of an hour, mid-overrun; the operator moved
    // on meanwhile. Nothing said the service stopped, so it has not.
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 64 * MIN, rolling, "song");
    await tick(NINE + 80 * MIN, "occ-b", "message");

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: an outage split the running service`);
      assert.equal(rec.current?.endedAt, null, `${name}: the record closed`);
    }
  });

  it("holds through the first tick after a restart, with nothing yet to say the service stopped", async () => {
    // As if a running record were resumed into memory at boot: the recorder
    // holds it, but has seen no tick of this process, running or stopped.
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 64 * MIN, rolling, "song");
    for (const [, rec] of RECORDERS) {
      rec.lastLiveAt = 0;
      rec.stoppedAt = 0;
      rec.splitOnRamp = null;
    }
    await tick(NINE + 66 * MIN, "occ-b", "message");

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: a restart split the running service`);
    }
  });

  it("holds through the first tick after a restart when the occurrence has no start time", async () => {
    await tick(NINE, "occ-a", "welcome");
    await airs(NINE + 2 * MIN, NINE + 64 * MIN, rolling, "song");
    for (const [, rec] of RECORDERS) {
      rec.lastLiveAt = 0;
      rec.stoppedAt = 0;
      rec.splitOnRamp = null;
    }
    START.delete("occ-b");
    try {
      await tick(NINE + 66 * MIN, "occ-b", "message");
    } finally {
      START.set("occ-b", ELEVEN);
    }

    for (const [name, rec] of RECORDERS) {
      assert.equal(rec.current?.serviceKey, keyFor("occ-a"), `${name}: a restart split the running service`);
    }
  });
});
