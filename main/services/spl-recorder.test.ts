// A plan item running a SECOND time must get its own SPL entry.
//
// The incident (18 Sep 2026): two services on one plan merged into a single
// record, and every recorder matched items by itemId alone. The timeline
// recorder's copy of that bug was fixed in 1.20.1 (see
// service-timeline-recorder.test.ts); this is the same bug in the SPL recorder,
// where the consequence is a peak and an Leq that mix two services' levels — the
// second service's quiet doors item folded into the first service's, so neither
// row read as what actually happened.
//
// Driven directly against recordSample/finalizePrevItem (private, reached via a
// cast) rather than through onLiveTick: what is under test is the open-or-new
// decision, not the transition machinery around it, which recorder-forget.test.ts
// covers. Sampling through onLiveTick would need a live Smaart meter.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { readForState } from "./fixtures/live-dto.js";

tempDataDir("stage-spl-rerun-", { home: true });

const { stageController } = await import("./stage-controller.js");

const { splRecorder } = await import("./spl-recorder.js");
const { flattenMetrics } = await import("./smaart-protocol.js");

type Metrics = Record<string, { max: number | null; avg: number | null; leq?: number | null; count: number }>;
type Item = {
  itemId: string;
  title: string;
  itemType?: string | null;
  sequence: number;
  metrics: Metrics;
  maxSpl: number | null;
  leqSpl?: number | null;
  sampleCount: number;
  startedAt: string;
  endedAt: string | null;
};
type Rec = {
  serviceKey: string;
  serviceDate: string;
  meterId: string | null;
  metricKey: string | null;
  startedAt: string;
  endedAt: string | null;
  items: Item[];
};
type Held = {
  current: Rec | null;
  currentKey: string | null;
  lastItemId: string | null;
  nextSequence: number;
  recordSample(
    itemId: string,
    title: string | null,
    itemType: string | null,
    sample: { meterId: string; metrics: Record<string, number> } | null,
    goingLiveAtMs: number,
  ): void;
  finalizePrevItem(): void;
};

const METRIC = "SPL A Slow";
function meter(v: number) {
  return { meterId: "m1", metrics: { [METRIC]: v } };
}

describe("spl-recorder: a re-run item gets its own entry", () => {
  const rec = splRecorder as unknown as Held;
  const RECORD_STARTED_AT = "2026-09-18T23:23:46.000Z";

  /** The first run of Doors, closed — as the first service left it. */
  function firstRun(endedAt: string | null): Item {
    return {
      itemId: "doors",
      title: "Doors",
      itemType: "item",
      sequence: 0,
      metrics: { [METRIC]: { max: 104, avg: null, leq: 101, count: 40 } },
      maxSpl: 104,
      leqSpl: 101,
      sampleCount: 40,
      startedAt: RECORD_STARTED_AT,
      endedAt,
    };
  }

  beforeEach(() => {
    rec.current = {
      serviceKey: "st1:plan:occ-1",
      serviceDate: "2026-09-18",
      meterId: "m1",
      metricKey: METRIC,
      startedAt: RECORD_STARTED_AT,
      endedAt: null,
      items: [],
    };
    // No archive writes from these samples: recordSpl is keyed off currentKey.
    rec.currentKey = null;
    rec.nextSequence = 1;
    rec.lastItemId = null;
  });

  it("starts a second entry when the same item goes live again long after its last run", () => {
    // The first run closed an hour and a half ago — the second service's Doors.
    const longAgo = new Date(Date.now() - 90 * 60_000).toISOString();
    rec.current!.items = [firstRun(longAgo)];

    rec.recordSample("doors", "Doors", "item", meter(78), Date.now());

    assert.equal(rec.current!.items.length, 2, "the re-run folded its samples into the finished first run");
    const [first, second] = rec.current!.items as [Item, Item];
    // The guard: without lastItemEntry/isStepBackTo, `first` would hold both
    // services — count 41 including a 78 dB sample — and there would be no
    // second entry at all.
    assert.equal(first.metrics[METRIC]!.max, 104, "the first run's max was rewritten");
    assert.equal(first.metrics[METRIC]!.leq, 101, "the first run's Leq was rewritten");
    assert.equal(first.metrics[METRIC]!.count, 40, "the second service's sample landed in the first run");
    assert.equal(first.endedAt, longAgo, "the first run was reopened");

    assert.equal(second.itemId, "doors");
    assert.equal(second.sequence, 1);
    assert.equal(second.endedAt, null);
    assert.equal(second.metrics[METRIC]!.max, 78, "the re-run's own max");
    assert.equal(second.metrics[METRIC]!.count, 1);
  });

  it("passes over a meter metric named __proto__ or constructor, and keeps one named prototype", () => {
    // As Smaart's JSON arrives: JSON.parse makes "__proto__" an own key.
    const sample = { meterId: "m1", metrics: JSON.parse('{"__proto__": 90, "constructor": 92, "prototype": 91, "SPL A Slow": 80}') as Record<string, number> };
    try {
      rec.recordSample("doors", "Doors", "item", sample, Date.now());
      assert.equal(({} as { max?: unknown }).max, undefined, "Object.prototype gained max");
      assert.equal((Object as unknown as { max?: unknown }).max, undefined, "Object gained max");
      assert.deepEqual(Object.keys(rec.current!.items.at(-1)!.metrics).sort(), [METRIC, "prototype"].sort());
    } finally {
      for (const f of ["max", "count", "leq", "avg"]) {
        delete (Object.prototype as Record<string, unknown>)[f];
        delete (Object as unknown as Record<string, unknown>)[f];
      }
    }
  });

  it("records metrics named after Object's own methods, from Smaart's JSON, without touching Object.prototype", () => {
    // Through flattenMetrics, as a reading arrives. Twice, so the second
    // sample finds the first's entry: that lookup is where toString read
    // Object.prototype.toString and wrote max onto it. Both a fresh item and
    // one resumed from disk (a plain object) are covered.
    const reading = () => ({
      meterId: "m1",
      metrics: flattenMetrics(JSON.parse('[{"toString":91},{"hasOwnProperty":93},{"__proto__":95},{"constructor":97},{"SPL A Slow":80}]')),
    });
    const clean = () => {
      for (const f of ["max", "count", "leq", "avg"]) {
        assert.equal((Object.prototype.toString as unknown as Record<string, unknown>)[f], undefined, `toString gained ${f}`);
        assert.equal((Object.prototype.hasOwnProperty as unknown as Record<string, unknown>)[f], undefined, `hasOwnProperty gained ${f}`);
        assert.equal((Object.prototype as Record<string, unknown>)[f], undefined, `Object.prototype gained ${f}`);
        assert.equal((Object as unknown as Record<string, unknown>)[f], undefined, `Object gained ${f}`);
      }
    };
    try {
      assert.equal(Object.getPrototypeOf(reading().metrics), null);
      const fresh = () => rec.current!.items.at(-1)!;
      for (const resumed of [false, true]) {
        if (resumed) rec.current!.items = [JSON.parse(JSON.stringify(firstRun(new Date(Date.now() - 50_000).toISOString())))];
        else rec.current!.items = [];
        rec.recordSample("doors", "Doors", "item", reading(), Date.now());
        rec.recordSample("doors", "Doors", "item", reading(), Date.now());
        clean();
        const m = fresh().metrics as Record<string, { max: number | null; count: number }>;
        assert.equal(m["toString"]?.count, 2, "toString was not recorded");
        assert.equal(m["toString"]?.max, 91);
        assert.equal(m["hasOwnProperty"]?.count, 2, "hasOwnProperty was not recorded");
        assert.equal(m["hasOwnProperty"]?.max, 93);
        // The two names an import refuses are passed over, so the box's own
        // export still imports (archive-check.ts).
        assert.equal(Object.hasOwn(m, "__proto__"), false);
        assert.equal(Object.hasOwn(m, "constructor"), false);
      }
    } finally {
      for (const target of [Object.prototype, Object.prototype.toString, Object.prototype.hasOwnProperty, Object]) {
        for (const f of ["max", "count", "leq", "avg"]) delete (target as unknown as Record<string, unknown>)[f];
      }
    }
  });

  it("keeps the two entries separate over a whole second run", () => {
    rec.current!.items = [firstRun(new Date(Date.now() - 90 * 60_000).toISOString())];
    for (const v of [70, 82, 75]) rec.recordSample("doors", "Doors", "item", meter(v), Date.now());

    assert.equal(rec.current!.items.length, 2, "a later sample started a third entry");
    const second = rec.current!.items[1]!;
    assert.equal(second.metrics[METRIC]!.max, 82);
    assert.equal(second.metrics[METRIC]!.count, 3);
    assert.equal(rec.current!.items[0]!.metrics[METRIC]!.count, 40);
  });

  it("reopens the entry on a step back within the same-service gap", () => {
    const fiftySecondsAgo = new Date(Date.now() - 50_000).toISOString();
    rec.current!.items = [firstRun(fiftySecondsAgo)];

    rec.recordSample("doors", "Doors", "item", meter(99), Date.now());

    assert.equal(rec.current!.items.length, 1, "a step back started a duplicate entry");
    const only = rec.current!.items[0]!;
    assert.equal(only.startedAt, RECORD_STARTED_AT, "a reopen must keep the original start");
    assert.equal(only.endedAt, null, "a reopened entry must be open again for finalizePrevItem to close");
    assert.equal(only.metrics[METRIC]!.count, 41, "the step back's sample belongs to the same run");
  });

  it("reopens an entry that was never closed, rather than duplicating it", () => {
    rec.current!.items = [firstRun(null)];
    rec.recordSample("doors", "Doors", "item", meter(90), Date.now());
    assert.equal(rec.current!.items.length, 1, "an open entry was duplicated");
  });

  // An item that never stopped in Planning Center is ONE run, however long this
  // box was away. The SPL recorder judged a step back by its own wall clock while
  // the timeline recorder used PCO's live_start_at, so a restart — or a meter
  // outage — longer than ten minutes split the sermon on the SPL record and left
  // it whole on the timeline: two recorders, one service, two answers.
  it("reopens an item that has been live in PCO throughout a long restart", () => {
    const wentLiveInPco = Date.now() - 40 * 60_000;
    // The last sample before the box went down, half an hour ago.
    const lastSampleBefore = new Date(Date.now() - 30 * 60_000).toISOString();
    rec.current!.items = [{ ...firstRun(lastSampleBefore), itemId: "sermon", title: "Sermon" }];

    rec.recordSample("sermon", "Sermon", "item", meter(88), wentLiveInPco);

    assert.equal(rec.current!.items.length, 1, "a restart split an item that never stopped in PCO");
    const only = rec.current!.items[0]!;
    assert.equal(only.endedAt, null, "the run must be open again");
    assert.equal(only.metrics[METRIC]!.count, 41, "the sample belongs to the run that is still on air");
  });

  it("finalizePrevItem closes the LAST run of an id, not the first", () => {
    const longAgo = new Date(Date.now() - 90 * 60_000).toISOString();
    rec.current!.items = [firstRun(longAgo)];
    rec.recordSample("doors", "Doors", "item", meter(78), Date.now());
    rec.lastItemId = "doors";
    rec.finalizePrevItem();

    const [first, second] = rec.current!.items as [Item, Item];
    assert.equal(first.endedAt, longAgo, "the finished first run was re-closed");
    assert.ok(second.endedAt, "the live run was left open forever");
  });
});

// Parking on the trailing buffer item below SERVICE END is how a service ends:
// Planning Center Live stays in an item, and only serviceEnded says it is over.
describe("spl-recorder: a reading parked past SERVICE END", () => {
  it("ends the open record, though Planning Center is still in an item", async () => {
    const rec = splRecorder as unknown as Held;
    const now = new Date().toISOString();
    rec.current = { serviceKey: "st1:plan:svc", serviceDate: now.slice(0, 10), meterId: null, metricKey: null, startedAt: now, endedAt: null, items: [] };
    rec.currentKey = "st1:plan:svc";
    rec.lastItemId = "item-9";
    await splRecorder.onLiveTick({
      mode: "item", currentItemId: "item-10", label: "Stream buffer", itemType: null, lengthSec: 90,
      liveStartAt: null, targetAt: null, serverNow: now, currentItemTitle: null, nextItemTitle: null,
      serviceTimeId: null, serviceTimeStartsAt: now, beforeServiceStart: false, serviceEnded: true,
    } as never, readForState(stageController.getState()));
    assert.ok(rec.current?.endedAt, "a reading parked past SERVICE END kept the record open");
  });
});

// A recording that a merge stuck on the disk let start resumes its record while
// the merge may be halfway through removing the folder. A rebuild then reads
// what is left and would resume with less than is stored.
describe("spl-recorder: resuming a service whose folder a merge or import holds", () => {
  it("resumes the stored record without rebuilding it from the raw files", async () => {
    const { sampleArchive } = await import("./archive/sample-archive.js");
    const { serviceDirName } = await import("./archive/archive-paths.js");
    const ctx = { serviceKey: "st1:held:t1", serviceDate: "2026-09-27" };
    // One raw row, where the stored record has none yet (a rebuild never takes
    // a record below what is stored, so this one would grow).
    sampleArchive.recordSpl(ctx, "i1", "Song", { "SPL A Slow": 90 });
    await sampleArchive.flush();
    const stored = {
      ...ctx, serviceTypeId: "st1", serviceTypeName: null, planId: "p1", planTitle: null, seriesTitle: null,
      serviceTimeId: "t1", serviceTimeStartsAt: null, meterId: null, metricKey: "SPL A Slow",
      startedAt: "2026-09-27T14:00:00.000Z", endedAt: null,
      items: [{ itemId: "i1", title: "Song", sequence: 0, metrics: {}, sampleCount: 0 }],
    };
    const resume = (r: unknown) => (splRecorder as unknown as { resumeRecord(r: unknown): Promise<{ items: { sampleCount?: number }[] }> }).resumeRecord(r);
    const held = await sampleArchive.withHold([serviceDirName(ctx.serviceKey, ctx.serviceDate)], () => resume(stored));
    assert.equal(held.items[0]?.sampleCount, 0, "a held folder was rebuilt from");
    // Not held: the rebuild runs as before.
    const free = await resume(stored);
    assert.equal(free.items[0]?.sampleCount, 1);
    // Not held, with fewer readings in the raw rows than stored: resumed as stored, not rebuilt from less.
    const more = { ...stored, items: [{ ...stored.items[0]!, metrics: { "SPL A Slow": { max: 95, avg: 90, leq: 90, count: 200 } }, sampleCount: 200 }] };
    assert.equal((await resume(more)).items[0]?.sampleCount, 200, "a resume rebuilt the record from fewer readings than stored");
  });
});
