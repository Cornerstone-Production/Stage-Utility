import { strict as assert } from "node:assert";
import { test } from "node:test";

import { recomputeAttendance } from "../attendance-aggregate.js";
import { encodeRow, parseRows } from "../csv.js";
import type { ServiceAttendance } from "../../types/history.js";
import {
  correctionFits,
  fillMissingFields,
  mergeAttendanceRecord,
  mergeByKey,
  mergeCsv,
  mergeRunsKeepingCorrections,
  mergeSplRecord,
  mergeTimelineRecord,
} from "./merge-records.js";

test("mergeByKey takes only what is missing, keeping the local entry on a clash", () => {
  const mine = [{ id: "a", who: "mine" }];
  const theirs = [
    { id: "a", who: "theirs" },
    { id: "b", who: "theirs" },
  ];
  assert.deepEqual(
    mergeByKey(mine, theirs, (v) => v.id),
    [
      { id: "a", who: "mine" },
      { id: "b", who: "theirs" },
    ],
  );
});

test("fillMissingFields takes an uploaded __proto__ field as a field, not as the result's prototype", () => {
  const theirs = JSON.parse('{"__proto__": {"polluted": true}, "b": 2}') as Record<string, unknown>;
  const out = fillMissingFields({ a: 1, b: null } as Record<string, unknown>, theirs);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal((out as { polluted?: unknown }).polluted, undefined);
  assert.equal(out.b, 2);
});

test("fillMissingFields never replaces a value this box actually has", () => {
  const out = fillMissingFields({ a: 1, b: null, c: undefined }, { a: 99, b: 2, c: 3 } as never);
  assert.deepEqual(out, { a: 1, b: 2, c: 3 });
});

test("fillMissingFields treats 0 and empty string as values, not gaps", () => {
  const out = fillMissingFields({ a: 0, b: "" }, { a: 5, b: "x" } as never);
  assert.deepEqual(out, { a: 0, b: "" });
});

test("SPL merge adds items this box never recorded and leaves its own alone", () => {
  const mine = { items: [{ itemId: "i1", sequence: 0, maxSpl: 90 }], meterId: null };
  const theirs = {
    items: [
      { itemId: "i1", sequence: 0, maxSpl: 120 },
      { itemId: "i2", sequence: 1, maxSpl: 88 },
    ],
    meterId: "m1",
  };
  const out = mergeSplRecord(mine, theirs).record;
  assert.equal(out.items!.length, 2);
  assert.equal((out.items![0] as unknown as { maxSpl: number }).maxSpl, 90, "local item untouched");
  assert.equal((out.items![1] as { itemId: string }).itemId, "i2", "missing item taken");
  assert.equal(out.meterId, "m1", "null local field filled");
});

// A plan item that ran twice is two entries, and a merge keyed on the item id
// alone contributed at most one of them — the second run's levels, or its
// timings, were dropped on the floor by every merge path in the app.
test("SPL merge keeps BOTH runs of an item the source recorded twice", () => {
  const mine = { items: [{ itemId: "doors", sequence: 0, maxSpl: 104 }], meterId: null };
  const theirs = {
    items: [
      { itemId: "doors", sequence: 0, maxSpl: 120 },
      { itemId: "song", sequence: 1, maxSpl: 99 },
      // The reprise this box never recorded.
      { itemId: "doors", sequence: 2, maxSpl: 78 },
    ],
    meterId: "m1",
  };
  const out = mergeSplRecord(mine, theirs).record;
  const doors = out.items!.filter((i) => i.itemId === "doors") as unknown as { maxSpl: number }[];
  assert.equal(doors.length, 2, "the source's second run of Doors was dropped");
  assert.equal(doors[0]!.maxSpl, 104, "the local run must not be overwritten");
  assert.equal(doors[1]!.maxSpl, 78, "the run taken is the source's SECOND one");
  assert.equal(out.items!.length, 3);
});

test("timeline merge keeps BOTH runs too", () => {
  const mine = { items: [{ itemId: "doors", sequence: 0, actualDurationSec: 497 }] };
  const theirs = {
    items: [
      { itemId: "doors", sequence: 0, actualDurationSec: 1 },
      { itemId: "doors", sequence: 1, actualDurationSec: 600 },
    ],
  };
  const out = mergeTimelineRecord(mine, theirs).record;
  assert.equal(out.items!.length, 2, "the source's second run was dropped");
  assert.equal((out.items![0] as unknown as { actualDurationSec: number }).actualDurationSec, 497);
  assert.equal((out.items![1] as unknown as { actualDurationSec: number }).actualDurationSec, 600);
});

// Why the key is the RUN INDEX and not `sequence`. Each recording numbers its
// own items, so two boxes watching one service disagree the moment either missed
// anything. Keyed on itemId + sequence, the SAME run recorded by both sides
// fails to match and is taken a second time: the merged record shows one item
// twice with two different levels, and merging stops being idempotent.
test("a merge does not duplicate a run both boxes recorded but numbered differently", () => {
  const mine = { items: [{ itemId: "doors", sequence: 0 }, { itemId: "song", sequence: 1 }] };
  // The same two runs off a box that also caught the pre-service, so everything
  // it recorded is numbered four higher.
  const theirs = { items: [{ itemId: "doors", sequence: 4 }, { itemId: "song", sequence: 5 }] };
  const out = mergeTimelineRecord(mine, theirs).record;
  assert.equal(out.items!.length, 2, "a run both boxes recorded was added a second time");
  assert.deepEqual(
    out.items!.map((i) => i.sequence),
    [0, 1],
    "the local entries must be the ones kept",
  );
});

// ── Item time corrections through an archive-import merge ──
//
// These used to ride through fillMissingFields, which is wrong twice over: it
// copies the incoming array only when this box has none, and it copies the keys
// verbatim onto a run list that has just been unioned.

test("an import merge keeps BOTH sides' item time corrections", () => {
  // Stamped: a correction of a run whose start cannot be read is one the edit route refuses.
  const mine = {
    items: [{ itemId: "doors", sequence: 0, startedAt: "2026-09-17T20:00:00.000Z" }],
    itemTimeEdits: [{ itemId: "doors", sequence: 0, endedAt: "2026-09-17T20:20:00.000Z", editedAt: "x" }],
  };
  const theirs = {
    items: [{ itemId: "doors", sequence: 0, startedAt: "2026-09-17T20:00:00.000Z" }, { itemId: "song", sequence: 1, startedAt: "2026-09-17T20:30:00.000Z" }],
    itemTimeEdits: [{ itemId: "song", sequence: 1, endedAt: "2026-09-17T21:00:00.000Z", editedAt: "y" }],
  };
  const { record, droppedItemTimeEdits } = mergeTimelineRecord(mine, theirs);
  assert.deepEqual(
    record.itemTimeEdits?.map((e) => `${e.itemId}#${String(e.sequence)}`).sort(),
    ["doors#0", "song#1"],
    "the incoming correction was dropped because this box already had one",
  );
  assert.deepEqual(droppedItemTimeEdits, []);
});

test("an incoming correction lands on the run it described, not on this box's same number", () => {
  // Their box caught the pre-service, so everything it recorded is numbered four
  // higher — the same disagreement mergeItemRuns exists for. Their correction is
  // keyed `song#5`; this box's `song` is sequence 1. Copied by value, the
  // correction named a run that is not the one it was made about.
  const mine = { items: [{ itemId: "doors", sequence: 0 }, { itemId: "song", sequence: 1 }] };
  const theirs = {
    items: [{ itemId: "doors", sequence: 4 }, { itemId: "song", sequence: 5 }],
    itemTimeEdits: [{ itemId: "song", sequence: 5, endedAt: "2026-09-17T21:00:00.000Z", editedAt: "y" }],
  };
  const { record, droppedItemTimeEdits } = mergeTimelineRecord(mine, theirs);
  assert.equal(record.items!.length, 2, "precondition: the runs were unioned, not duplicated");
  assert.equal(record.itemTimeEdits, undefined, "their run lost the clash, so its correction goes with it");
  assert.deepEqual(
    droppedItemTimeEdits.map((e) => `${e.itemId}#${String(e.sequence)}`),
    ["song#5"],
    "and it must be REPORTED, not discarded in silence",
  );
});

test("an incoming correction for a run only they have is carried", () => {
  const mine = { items: [{ itemId: "doors", sequence: 0, startedAt: "2026-09-17T20:00:00.000Z" }] };
  const theirs = {
    items: [{ itemId: "doors", sequence: 0, startedAt: "2026-09-17T20:00:00.000Z" }, { itemId: "song", sequence: 1, startedAt: "2026-09-17T20:30:00.000Z" }],
    itemTimeEdits: [{ itemId: "song", sequence: 1, endedAt: "2026-09-17T21:00:00.000Z", editedAt: "y" }],
  };
  const { record, droppedItemTimeEdits } = mergeTimelineRecord(mine, theirs);
  assert.deepEqual(record.itemTimeEdits?.map((e) => `${e.itemId}#${String(e.sequence)}`), ["song#1"]);
  assert.deepEqual(droppedItemTimeEdits, []);
});

// ── What counts as a dropped correction ──
//
// Dropped means it should have applied and did not. The kept set and every row
// are as they were before the report was fixed: each case pins the merged record.

const T0 = "2026-09-17T20:30:00.000Z";
const song = () => [{ itemId: "song", sequence: 0, startedAt: T0 }];
const fix = (endedAt: string, editedAt: string, sequence = 0) => ({ itemId: "song", sequence, endedAt, editedAt });
const END1 = "2026-09-17T20:40:00.000Z";
const END2 = "2026-09-17T20:45:00.000Z";
const labels = (edits: { itemId: string; sequence: number }[]) => edits.map((e) => `${e.itemId}#${String(e.sequence)}`);

test("two corrections for one run on one side: the later is kept and the earlier is not dropped", () => {
  const r = mergeTimelineRecord({ items: song(), itemTimeEdits: [fix(END1, "a"), fix(END2, "b")] }, { items: [] });
  assert.deepEqual(r.record.itemTimeEdits, [fix(END2, "b")]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("two corrections for one run on THEIR side, whose run is only theirs: the later is kept, nothing dropped", () => {
  const r = mergeTimelineRecord({ items: [] }, { items: song(), itemTimeEdits: [fix(END1, "a"), fix(END2, "b")] });
  assert.deepEqual(r.record.itemTimeEdits, [fix(END2, "b")]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("the same correction on both sides (this box's own archive re-imported) is kept and not dropped", () => {
  const r = mergeTimelineRecord(
    { items: song(), itemTimeEdits: [fix(END2, "b")] },
    { items: song(), itemTimeEdits: [fix(END2, "b")] },
  );
  assert.deepEqual(r.record.itemTimeEdits, [fix(END2, "b")]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("the same correction under their other numbering is still the same correction", () => {
  const r = mergeTimelineRecord(
    { items: [{ itemId: "song", sequence: 1, startedAt: T0 }], itemTimeEdits: [fix(END2, "b", 1)] },
    { items: [{ itemId: "song", sequence: 5, startedAt: T0 }], itemTimeEdits: [fix(END2, "b", 5)] },
  );
  assert.deepEqual(r.record.itemTimeEdits, [fix(END2, "b", 0)]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("a different correction for the same run on each side: theirs loses and is reported", () => {
  const r = mergeTimelineRecord(
    { items: song(), itemTimeEdits: [fix(END1, "mine")] },
    { items: song(), itemTimeEdits: [fix(END2, "theirs")] },
  );
  assert.deepEqual(r.record.itemTimeEdits, [fix(END1, "mine")]);
  assert.deepEqual(r.droppedItemTimeEdits, [fix(END2, "theirs")]);
});

test("a correction only the other side has, of a run both recorded at the same moment, is kept and not reported", () => {
  const r = mergeTimelineRecord({ items: song() }, { items: song(), itemTimeEdits: [fix(END1, "theirs")] });
  assert.deepEqual(r.record.itemTimeEdits, [fix(END1, "theirs")]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("the same correction made at different moments on the two sides is one copy, and not reported", () => {
  const r = mergeTimelineRecord({ items: song(), itemTimeEdits: [fix(END1, "mine")] }, { items: song(), itemTimeEdits: [fix(END1, "theirs")] });
  assert.deepEqual(r.record.itemTimeEdits, [fix(END1, "mine")]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("their correction of a run recorded at another moment than this box's nth run is reported, not carried", () => {
  // Their only Song is the reprise; this box's only Song is the first one.
  const r = mergeTimelineRecord(
    { items: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:10:00.000Z", endedAt: "2026-09-17T20:15:00.000Z" }] },
    { items: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:40:00.000Z", endedAt: "2026-09-17T20:45:00.000Z" }], itemTimeEdits: [fix("2026-09-17T20:44:00.000Z", "theirs")] },
  );
  assert.equal(r.record.itemTimeEdits, undefined);
  assert.deepEqual(labels(r.droppedItemTimeEdits), ["song#0"]);
});

test("their correction that would leave this box's run ending before it starts is reported, not carried", () => {
  const r = mergeTimelineRecord(
    { items: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:10:00.000Z", endedAt: "2026-09-17T20:30:00.000Z" }] },
    { items: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:12:00.000Z", endedAt: "2026-09-17T20:40:00.000Z" }], itemTimeEdits: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:35:00.000Z", editedAt: "theirs" }] },
  );
  assert.equal(r.record.itemTimeEdits, undefined);
  assert.deepEqual(labels(r.droppedItemTimeEdits), ["song#0"]);
});

test("a correction whose run is on neither side is reported, on each side", () => {
  const r = mergeTimelineRecord(
    { items: song(), itemTimeEdits: [fix(END1, "a", 9)] },
    { items: [], itemTimeEdits: [fix(END2, "b", 3)] },
  );
  assert.equal(r.record.itemTimeEdits, undefined);
  assert.deepEqual(labels(r.droppedItemTimeEdits), ["song#3"], "the archive's");
  assert.deepEqual(labels(r.ownItemTimeEditsDropped), ["song#9"], "this box's own, apart");
});

test("no corrections: nothing kept, nothing dropped, no key written", () => {
  const r = mergeTimelineRecord({ items: song() }, { items: song() });
  assert.ok(!("itemTimeEdits" in r.record));
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("a correction ending before its run began (a rebuild can leave one) is reported, and the runs still merge", () => {
  // The shape this fixture held before it was stamped valid: b starts at 20:50
  // and its correction ends at 20:45.
  const r = mergeTimelineRecord(
    { items: [{ itemId: "a", sequence: 0, startedAt: T0 }] },
    { items: [{ itemId: "b", sequence: 0, startedAt: "2026-09-17T20:50:00.000Z" }], itemTimeEdits: [{ itemId: "b", sequence: 0, endedAt: END2, editedAt: "t" }] },
  );
  assert.deepEqual(r.record.items?.map((i) => i.itemId), ["a", "b"], "their run of b still comes in");
  assert.equal(r.record.itemTimeEdits, undefined);
  assert.deepEqual(labels(r.droppedItemTimeEdits), ["b#0"]);
});

test("corrections on both sides for different runs: both kept, nothing dropped", () => {
  const r = mergeTimelineRecord(
    { items: [{ itemId: "a", sequence: 0, startedAt: T0 }], itemTimeEdits: [{ itemId: "a", sequence: 0, endedAt: END1, editedAt: "m" }] },
    // b starts at 20:42, so its end at 20:45 is after its start: a correction the edit route takes.
    { items: [{ itemId: "b", sequence: 0, startedAt: "2026-09-17T20:42:00.000Z" }], itemTimeEdits: [{ itemId: "b", sequence: 0, endedAt: END2, editedAt: "t" }] },
  );
  assert.deepEqual(r.record.itemTimeEdits, [
    { itemId: "a", sequence: 0, endedAt: END1, editedAt: "m" },
    { itemId: "b", sequence: 1, endedAt: END2, editedAt: "t" },
  ]);
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

// ── The one merge of corrections, and its two rules ──

const atMin = (min: number) => new Date(Date.parse("2026-09-17T20:00:00.000Z") + min * 60_000).toISOString();
const runAt = (itemId: string, sequence: number, from: number, to: number | null) => ({
  itemId, sequence, startedAt: atMin(from), endedAt: to == null ? null : atMin(to),
});

test("correctionFits: an end strictly after the start, where there is an end", () => {
  const run = { startedAt: atMin(10), endedAt: atMin(20) };
  assert.equal(correctionFits(run, { startedAt: atMin(12) }), true);
  assert.equal(correctionFits(run, { startedAt: atMin(20) }), false, "a start on the end leaves no span");
  assert.equal(correctionFits(run, { startedAt: atMin(25) }), false, "a start past the run's own end");
  assert.equal(correctionFits(run, { endedAt: atMin(5) }), false);
  assert.equal(correctionFits({ startedAt: atMin(10), endedAt: null }, { startedAt: atMin(30) }), true, "a live run has no end to cross");
  assert.equal(correctionFits(run, { endedAt: "junk" }), false, "an end set that cannot be read is no span");
});

test("a correction of a run both recorded lands only on a run that is the same moment", () => {
  const edit = { itemId: "song", sequence: 0, endedAt: atMin(46), editedAt: "x" };
  // Their reprise (the nth run of their record) against this box's first Song (the nth of this one).
  const reprise = mergeRunsKeepingCorrections(
    { items: [runAt("song", 0, 10, 15), runAt("talk", 1, 15, 33), runAt("song", 2, 33, 38)] },
    { items: [runAt("song", 0, 33, 38)], itemTimeEdits: [edit] },
  );
  assert.deepEqual(reprise.edits, []);
  assert.deepEqual(reprise.notApplied, [edit]);
  // Runs that only touch are two runs.
  const touching = mergeRunsKeepingCorrections({ items: [runAt("song", 0, 10, 15)] }, { items: [runAt("song", 0, 15, 50)], itemTimeEdits: [edit] });
  assert.deepEqual(touching.notApplied, [edit]);
  // Overlapping, and a run still live when its recording stopped reaches past every later moment.
  const live = mergeRunsKeepingCorrections({ items: [runAt("song", 0, 10, null)] }, { items: [runAt("song", 0, 40, 50)], itemTimeEdits: [edit] });
  assert.deepEqual(live.notApplied, []);
  assert.deepEqual(live.edits, [{ ...edit, sequence: 0 }]);
  // A start that cannot be read is not the same moment as anything.
  const unread = mergeRunsKeepingCorrections<{ itemId: string; sequence: number; startedAt?: string; endedAt?: string | null }, typeof edit>(
    { items: [{ itemId: "song", sequence: 0 }] },
    { items: [runAt("song", 0, 10, 50)], itemTimeEdits: [edit] },
  );
  assert.deepEqual(unread.notApplied, [edit]);
});

test("the same instant spelled two ways is the same correction", () => {
  const r = mergeRunsKeepingCorrections(
    { items: [runAt("song", 0, 10, 20)], itemTimeEdits: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:12:00Z", editedAt: "mine" }] },
    { items: [runAt("song", 0, 10, 20)], itemTimeEdits: [{ itemId: "song", sequence: 0, startedAt: "2026-09-17T20:12:00.000Z", editedAt: "theirs" }] },
  );
  assert.deepEqual(r.notApplied, [], "one instant is not a conflict");
  assert.equal(r.edits.length, 1);
});

test("an import never writes a correction this box's edit route would refuse: outside its window", () => {
  const mine = { startedAt: atMin(0), endedAt: atMin(30), items: [runAt("a", 0, 1, 10)] };
  const early = mergeTimelineRecord(mine, { startedAt: atMin(-10), endedAt: atMin(60), items: [runAt("a", 0, 1, 10)], itemTimeEdits: [{ itemId: "a", sequence: 0, startedAt: atMin(-5), editedAt: "t" }] });
  assert.equal(early.record.itemTimeEdits, undefined, "a start before this box's window");
  assert.deepEqual(labels(early.droppedItemTimeEdits), ["a#0"]);
  const late = mergeTimelineRecord(structuredClone(mine), { startedAt: atMin(0), endedAt: atMin(60), items: [runAt("a", 0, 1, 10)], itemTimeEdits: [{ itemId: "a", sequence: 0, endedAt: atMin(50), editedAt: "t" }] });
  assert.equal(late.record.itemTimeEdits, undefined, "an end past this box's window");
  assert.deepEqual(labels(late.droppedItemTimeEdits), ["a#0"]);
});

test("an import never writes a correction on a run only the archive has outside this box's window", () => {
  const r = mergeTimelineRecord(
    { startedAt: atMin(0), endedAt: atMin(60), items: [runAt("a", 0, 1, 10)] },
    { startedAt: atMin(-10), endedAt: atMin(60), items: [runAt("a", 0, 1, 10), runAt("b", 1, 12, 20)], itemTimeEdits: [{ itemId: "b", sequence: 1, startedAt: atMin(-5), editedAt: "t" }] },
  );
  assert.equal(r.record.items?.length, 2, "precondition: their run of b comes across");
  assert.equal(r.record.itemTimeEdits, undefined, "its correction starts before this box's window");
  assert.deepEqual(labels(r.droppedItemTimeEdits), ["b#1"]);
});

test("an import never keeps this box's own correction that no longer fits once its open record is closed", () => {
  // This box's record was open; the archive's end fills it, at 30.
  const r = mergeTimelineRecord(
    { startedAt: atMin(0), endedAt: null, items: [runAt("a", 0, 1, 10)], itemTimeEdits: [{ itemId: "a", sequence: 0, endedAt: atMin(45), editedAt: "mine" }] },
    { startedAt: atMin(0), endedAt: atMin(30), items: [runAt("a", 0, 1, 10)] },
  );
  assert.equal(r.record.endedAt, atMin(30), "precondition: the record now ends at 30");
  assert.equal(r.record.itemTimeEdits, undefined, "an end past the record's own end is not written");
  assert.deepEqual(labels(r.ownItemTimeEditsDropped), ["a#0"], "named as this box's own");
  assert.deepEqual(r.droppedItemTimeEdits, []);
});

test("a run left open in a closed record ran at most until the record closed", () => {
  const r = mergeTimelineRecord(
    { items: [runAt("a", 0, 40, 45)] },
    { endedAt: atMin(20), items: [runAt("a", 0, 1, null)], itemTimeEdits: [{ itemId: "a", sequence: 0, startedAt: atMin(2), editedAt: "t" }] },
  );
  assert.equal(r.record.itemTimeEdits, undefined, "not carried onto the reprise at 40");
  assert.deepEqual(labels(r.droppedItemTimeEdits), ["a#0"]);
});

test("the same correction on both sides is one copy, whenever each was made", () => {
  const r = mergeRunsKeepingCorrections(
    { items: [runAt("song", 0, 10, 20)], itemTimeEdits: [{ itemId: "song", sequence: 0, endedAt: atMin(18), editedAt: "mine" }] },
    { items: [runAt("song", 4, 10, 20)], itemTimeEdits: [{ itemId: "song", sequence: 4, endedAt: atMin(18), editedAt: "theirs" }] },
  );
  assert.deepEqual(r.edits, [{ itemId: "song", sequence: 0, endedAt: atMin(18), editedAt: "mine" }]);
  assert.deepEqual(r.notApplied, []);
});

// The binding pairs a run both records have the way the run union does (pairRuns).
// Were it to pair otherwise (by sequence, say), a correction would land on a run
// recorded at another moment, or be reported for a run the union kept. Judged by
// the raw times the correction lands on, never by a copy of the pairing.
test("a correction lands on the run the union keeps for it (generated pairs)", () => {
  let seed = 20261223;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * n); // the high bits: an LCG's low bits cycle
  };
  let carried = 0;
  for (let n = 0; n < 1000; n++) {
    let t = 0;
    const mineItems = Array.from({ length: rnd(6) }, () => {
      const from = t;
      t += 2 + rnd(5);
      return runAt("abc"[rnd(3)]!, 0, from, t);
    });
    // Each record numbers its own runs, often not in its array order.
    const renumber = (items: { sequence: number }[]) => {
      const seqs = items.map((_, i) => i).sort(() => rnd(3) - 1);
      items.forEach((it, i) => (it.sequence = seqs[i]!));
    };
    renumber(mineItems);
    // Theirs: the same runs at the same moments, plus some only theirs has.
    const theirItems = [...mineItems.map((r) => ({ ...r })), ...Array.from({ length: rnd(3) }, () => runAt("abc"[rnd(3)]!, 0, t + rnd(5), t + 6))];
    renumber(theirItems);
    const edits = theirItems.filter(() => rnd(2) === 0).map((r, i) => ({ itemId: r.itemId, sequence: r.sequence, endedAt: atMin((Date.parse(r.endedAt!) - Date.parse(atMin(0))) / 60_000 - 0.5), editedAt: `t${i}` }));
    const from = new Map(edits.map((e) => [e, theirItems.find((r) => r.sequence === e.sequence)!.startedAt]));
    const r = mergeRunsKeepingCorrections({ items: mineItems }, { items: theirItems, itemTimeEdits: edits });
    const pair = JSON.stringify({ mineItems, theirItems, edits });
    assert.deepEqual(r.notApplied, [], `pair ${n}: ${pair}`);
    assert.equal(r.edits.length, edits.length, pair);
    for (const e of r.edits) {
      const onto = r.items[e.sequence]!;
      const made = edits.find((x) => x.editedAt === e.editedAt)!;
      assert.equal(onto.itemId, e.itemId, pair);
      assert.equal(onto.startedAt, from.get(made), `pair ${n}: landed on a run recorded at another moment: ${pair}`);
    }
    carried += r.edits.length;
  }
  assert.ok(carried > 500, `the generator exercised the carry (${carried})`);
});

test("attendance merge unions samples by timestamp and re-sorts", () => {
  const mine = { samples: [{ t: "2026-07-26T09:00:00.000Z", attendance: 10, occupancy: 10 }] };
  const theirs = {
    samples: [
      { t: "2026-07-26T08:30:00.000Z", attendance: 2, occupancy: 2 },
      { t: "2026-07-26T09:00:00.000Z", attendance: 999, occupancy: 999 },
      { t: "2026-07-26T09:30:00.000Z", attendance: 40, occupancy: 35 },
    ],
  };
  const out = mergeAttendanceRecord(mine, theirs).record;
  assert.deepEqual(
    out.samples!.map((s) => s.t),
    ["2026-07-26T08:30:00.000Z", "2026-07-26T09:00:00.000Z", "2026-07-26T09:30:00.000Z"],
  );
  const clash = out.samples!.find((s) => s.t === "2026-07-26T09:00:00.000Z") as unknown as { attendance: number };
  assert.equal(clash.attendance, 10, "local sample kept on a timestamp clash");
});

test("attendance merge recomputes the peak over the filled gap", () => {
  // A peak taken over a gap is wrong the moment the gap is filled.
  const mine = { samples: [{ t: "t2", attendance: 10, occupancy: 10 }], peakAttendance: 10, peakOccupancy: 10 };
  const theirs = { samples: [{ t: "t1", attendance: 500, occupancy: 480 }] };
  const out = mergeAttendanceRecord(mine, theirs).record;
  assert.equal(out.peakAttendance, 500);
  assert.equal(out.peakOccupancy, 480);
});

test("timeline merge adds missing items in time order", () => {
  const mine = { items: [{ itemId: "b", sequence: 1, startedAt: "2026-07-26T09:10:00.000Z" }] };
  const theirs = {
    items: [
      { itemId: "a", sequence: 0, startedAt: "2026-07-26T09:00:00.000Z" },
      { itemId: "b", sequence: 1, startedAt: "2026-07-26T09:10:00.000Z" },
    ],
  };
  const out = mergeTimelineRecord(mine, theirs).record;
  assert.deepEqual(
    out.items!.map((i) => i.itemId),
    ["a", "b"],
  );
});

test("CSV merge unions rows and keeps them ordered by timestamp", () => {
  const mine = encodeRow(["at", "db"]) + encodeRow(["09:00", 90]) + encodeRow(["09:02", 92]);
  const theirs = encodeRow(["at", "db"]) + encodeRow(["09:01", 91]) + encodeRow(["09:02", 92]);
  const out = mergeCsv(mine, theirs, parseRows, encodeRow);
  assert.deepEqual(parseRows(out as string), [
    ["at", "db"],
    ["09:00", "90"],
    ["09:01", "91"],
    ["09:02", "92"],
  ]);
});

test("CSV merge keeps a different row stamped in the same millisecond as a local one", () => {
  const mine = encodeRow(["at", "db"]) + encodeRow(["09:02", 92]);
  const theirs = encodeRow(["at", "db"]) + encodeRow(["09:02", 999]);
  const out = mergeCsv(mine, theirs, parseRows, encodeRow);
  assert.deepEqual(parseRows(out as string), [
    ["at", "db"],
    ["09:02", "92"],
    ["09:02", "999"],
  ]);
});

test("CSV merge collapses an incoming row identical to a local one, so a re-import changes nothing", () => {
  const mine = encodeRow(["at", "db"]) + encodeRow(["09:00", 90]) + encodeRow(["09:02", 92]);
  assert.equal(mergeCsv(mine, mine, parseRows, encodeRow), mine);
});

test("CSV merge keeps every copy of a row that is genuinely there twice, on whichever side", () => {
  const head = encodeRow(["at", "db"]);
  const once = head + encodeRow(["09:05", 95]);
  const twice = head + encodeRow(["09:05", 95]) + encodeRow(["09:05", 95]);
  assert.equal(mergeCsv(once, twice, parseRows, encodeRow), twice, "local x1, incoming x2");
  assert.equal(mergeCsv(twice, once, parseRows, encodeRow), twice, "local x2, incoming x1");
  assert.equal(mergeCsv(twice, twice, parseRows, encodeRow), twice, "equal counts change nothing");
  const other = head + encodeRow(["09:00", 90]);
  assert.deepEqual(parseRows(mergeCsv(other, twice, parseRows, encodeRow) as string).length, 4, "none local: both incoming kept");
});

test("CSV merge refuses to interleave files with different column sets", () => {
  const mine = encodeRow(["at", "db"]) + encodeRow(["09:00", 90]);
  const theirs = encodeRow(["at", "db", "lceq"]) + encodeRow(["09:01", 91, 95]);
  assert.equal(mergeCsv(mine, theirs, parseRows, encodeRow), null);
});

test("CSV merge of an empty side returns the other unchanged", () => {
  const mine = encodeRow(["at", "db"]) + encodeRow(["09:00", 90]);
  assert.equal(mergeCsv("", mine, parseRows, encodeRow), mine);
  assert.equal(mergeCsv(mine, "", parseRows, encodeRow), mine);
});

test("merging is idempotent — running it twice changes nothing", () => {
  const mine = { items: [{ itemId: "i1", sequence: 0 }] };
  const theirs = { items: [{ itemId: "i2", sequence: 1 }] };
  const once = mergeSplRecord(mine, theirs).record;
  const twice = mergeSplRecord(once, theirs).record;
  assert.deepEqual(twice, once);
});

test("a ramp or taper sample never sets the peak", () => {
  // The recorder tags ramp/taper and leaves the service proper untagged, so that an
  // emptying or filling room cannot set the peak. Merging must respect that: a real
  // record came back as 1915 instead of its stored 1810 off a taper sample.
  const mine = {
    samples: [{ t: "t2", attendance: 1810, occupancy: 1700 }],
    peakAttendance: 1810,
    peakOccupancy: 1700,
  };
  const theirs = {
    samples: [
      { t: "t1", attendance: 1915, occupancy: 1800, phase: "post" as const },
      { t: "t3", attendance: 1400, occupancy: 1300, phase: "pre" as const },
    ],
  };
  const out = mergeAttendanceRecord(mine, theirs).record;
  assert.equal(out.samples!.length, 3, "the tagged samples are still kept");
  assert.equal(out.peakAttendance, 1810, "the taper sample did not raise the peak");
  assert.equal(out.peakOccupancy, 1700);
});

test("an in-service sample from the other machine does raise the peak", () => {
  const mine = { samples: [{ t: "t2", attendance: 100, occupancy: 90 }], peakAttendance: 100, peakOccupancy: 90 };
  const theirs = { samples: [{ t: "t1", attendance: 500, occupancy: 480 }] }; // untagged = in service
  const out = mergeAttendanceRecord(mine, theirs).record;
  assert.equal(out.peakAttendance, 500);
  assert.equal(out.peakOccupancy, 480);
});

// ── Two boxes, two baselines ────────────────────────────────────────────────
//
// Each box stores attendance as the raw daily counter minus ITS OWN baseline:
// the counter's value when that box's record began. Box A opened the 9am at a
// raw count of 500; box B, restarted ten minutes in, opened its record at 520.
// The two boxes stamp samples from separate clocks, so their timestamps almost
// never match and a union keeps nearly all of both series. Unshifted, every B
// sample read twenty people lower than its A neighbour and the merged curve
// saw-toothed across the whole overlap, while lastAttendance and minOccupancy
// kept A's pre-merge values.

const T9 = Date.parse("2026-07-26T09:00:00.000Z");
/** The raw daily counter at minute `m`: two people a minute. */
const rawAt = (m: number) => 500 + 2 * m;

/** A box's record of minutes `from`..`to`, baselined at its own first reading,
 *  stamped `skewSec` seconds off the minute. */
function boxRecord(from: number, to: number, skewSec: number, occupancy: (m: number) => number) {
  const baseline = rawAt(from);
  const minutes = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const samples = minutes.map((m) => ({
    t: new Date(T9 + m * 60_000 + skewSec * 1000).toISOString(),
    attendance: rawAt(m) - baseline,
    occupancy: occupancy(m),
  }));
  return {
    serviceKey: "st1:plan:9am",
    attendanceBaseline: baseline,
    totalAttendance: rawAt(to),
    samples,
    peakAttendance: rawAt(to) - baseline,
    peakOccupancy: Math.max(...minutes.map(occupancy)),
    minOccupancy: Math.min(...minutes.map(occupancy)),
    lastAttendance: rawAt(to) - baseline,
    lastOccupancy: occupancy(to),
  };
}

test("two boxes with different baselines import to one continuous curve", () => {
  const a = boxRecord(0, 25, 0, () => 300); // this box: 9:00-9:25, baseline 500
  const b = boxRecord(10, 30, 7, (m) => (m === 28 ? 250 : 310)); // the archive's box: 9:10-9:30, baseline 520

  const out = mergeAttendanceRecord(a, b).record as ReturnType<typeof boxRecord>;

  // Every sample in ONE frame: the earlier baseline, raw 500.
  assert.equal(out.attendanceBaseline, 500);
  const series = out.samples.map((s) => s.attendance);
  for (let i = 1; i < series.length; i++) {
    assert.ok(series[i]! >= series[i - 1]!, `saw-tooth at sample ${i}: ${series.slice(Math.max(0, i - 2), i + 2).join(", ")}`);
  }
  assert.equal(series.at(-1), rawAt(30) - 500, "the archive's tail reads in this box's frame");
  assert.equal(out.lastAttendance, rawAt(30) - 500, "last comes from the later of the two recordings");
  assert.equal(out.lastOccupancy, 310);
  assert.equal(out.peakAttendance, rawAt(30) - 500);
  assert.equal(out.minOccupancy, 250, "the archive's lower floor is not lost");
});

test("an archive whose box started first moves this box's samples into its frame", () => {
  const a = boxRecord(10, 30, 0, () => 300); // this box restarted: baseline 520
  const b = boxRecord(0, 20, 7, () => 300); // the archive's box was there from the start: 500

  const out = mergeAttendanceRecord(a, b).record as ReturnType<typeof boxRecord>;

  assert.equal(out.attendanceBaseline, 500, "the earlier baseline");
  const series = out.samples.map((s) => s.attendance);
  for (let i = 1; i < series.length; i++) assert.ok(series[i]! >= series[i - 1]!, `saw-tooth at ${i}`);
  assert.equal(series.at(-1), rawAt(30) - 500);
  assert.equal(out.peakAttendance, rawAt(30) - 500, "this box's stored peak moved into the merged frame");
  assert.deepEqual(a.samples[0], { t: new Date(T9 + 10 * 60_000).toISOString(), attendance: 0, occupancy: 300 }, "the local record's own samples are not mutated");
});

test("a figure a recording stored is a floor the samples cannot lower", () => {
  // The recorder takes its peak and floor off every reading but keeps a sample
  // only every 30 seconds, so the stored figures can lie outside the samples.
  const a = { ...boxRecord(0, 10, 0, () => 300), peakAttendance: 99, peakOccupancy: 410, minOccupancy: 120 };
  const b = boxRecord(5, 15, 7, () => 300);

  const out = mergeAttendanceRecord(a, b).record;

  assert.equal(out.peakAttendance, Math.max(99, rawAt(15) - 500));
  assert.equal(out.peakOccupancy, 410);
  assert.equal(out.minOccupancy, 120);
});

test("importing a recording that adds nothing leaves the record as it was", () => {
  const a = { ...boxRecord(0, 20, 0, (m) => 300 + m), peakAttendance: 41, minOccupancy: 290, lastAttendance: 41 };
  const b = { ...a, samples: a.samples.slice(3, 9) };
  assert.deepEqual(mergeAttendanceRecord(a, b).record, a);
});

test("an attendance merge is idempotent across two baselines", () => {
  const a = boxRecord(0, 25, 0, () => 300);
  const b = boxRecord(10, 30, 7, (m) => (m === 28 ? 250 : 310));
  const once = mergeAttendanceRecord(a, b).record;
  assert.deepEqual(mergeAttendanceRecord(once, b).record, once);
});

test("a baseline that is not a number shifts nothing, and the merge says it could not align", () => {
  const a = boxRecord(0, 10, 0, () => 300);
  const b = { ...boxRecord(5, 15, 7, () => 300), attendanceBaseline: "520" as unknown as number };

  const { record, frames } = mergeAttendanceRecord(a, b);

  assert.equal(frames, "unknown");
  assert.equal(record.attendanceBaseline, 500);
  assert.ok(record.samples!.every((s) => Number.isFinite((s as { attendance: number }).attendance)), "no NaN reached a sample");
  assert.equal(mergeAttendanceRecord(a, boxRecord(5, 15, 7, () => 300)).frames, "aligned");
});

test("a stored peak above the samples moves into the merged frame with them", () => {
  // This box restarted (baseline 520) and its recorder saw a peak of 50 that no
  // kept sample holds; the archive's box was there from 500.
  const a = { ...boxRecord(10, 20, 0, () => 300), peakAttendance: 50 };
  const b = boxRecord(0, 15, 7, () => 300);

  const out = mergeAttendanceRecord(a, b).record;

  assert.equal(out.attendanceBaseline, 500);
  assert.equal(out.peakAttendance, 50 + 20, "the stored peak was not shifted with this box's samples");
});

test("a ramp-only recording's stored 0 is not a floor once shifted", () => {
  const a = { ...boxRecord(0, 2, 0, () => 300), peakAttendance: 4 }; // in service, peak 4, baseline 500
  const ramp = boxRecord(20, 25, 7, () => 300); // baseline 540, every sample before the service
  const b = { ...ramp, samples: ramp.samples.map((s) => ({ ...s, phase: "pre" as const })), peakAttendance: 0, minOccupancy: null };

  const out = mergeAttendanceRecord(a, b).record;

  assert.equal(out.peakAttendance, 4, "the ramp's stored 0, shifted by 40, became a peak of 40");
});

test("an incoming sample that is not a reading is left out and counted, and no figure is poisoned", () => {
  const a = boxRecord(0, 10, 0, () => 300);
  const b = boxRecord(5, 15, 7, () => 300);
  const bad = [
    { t: "2026-07-26T09:05:30.000Z", attendance: "12", occupancy: 300 },
    { t: "2026-07-26T09:05:40.000Z", occupancy: 300 },
    null,
  ];
  const { record, skippedSamples } = mergeAttendanceRecord(a, { ...b, samples: [...b.samples, ...bad] as never });

  assert.equal(skippedSamples, 3);
  assert.equal(record.samples!.length, a.samples.length + b.samples.length);
  for (const f of ["peakAttendance", "peakOccupancy", "minOccupancy", "lastAttendance", "lastOccupancy"] as const) {
    assert.ok(Number.isFinite(record[f]), `${f} is ${String(record[f])}`);
  }
  assert.equal(record.peakAttendance, rawAt(15) - 500);
  assert.equal(mergeAttendanceRecord(a, { ...b, samples: "not a list" as never }).record.peakAttendance, a.peakAttendance, "a samples field that is not a list adds nothing");
});

test("a merge that could not align keeps this box's baseline rather than adopting the other's", () => {
  const a = { ...boxRecord(0, 10, 0, () => 300), attendanceBaseline: null };
  const b = { ...boxRecord(5, 15, 7, () => 300), attendanceUnaligned: true as const };
  const { record, frames } = mergeAttendanceRecord(a, b);
  assert.equal(frames, "implausible");
  assert.equal(record.attendanceBaseline, null, "a known baseline stamped on a mixed series makes the next merge shift it");
});

test("the raw daily total takes the later, larger figure", () => {
  const a = boxRecord(0, 25, 0, () => 300);
  const b = boxRecord(10, 30, 7, () => 300);
  assert.equal(mergeAttendanceRecord(a, b).record.totalAttendance, rawAt(30));
});

test("this box's own sample that is not a number is carried as it is, never shifted or counted", () => {
  // A record taken whole by an earlier import is this box's own from then on.
  const a = boxRecord(10, 15, 0, () => 300); // baseline 520
  a.samples[1] = { ...a.samples[1]!, attendance: "12" as unknown as number };
  const b = boxRecord(0, 12, 7, () => 300); // baseline 500

  const out = mergeAttendanceRecord(a, b).record;

  const carried = out.samples!.find((s) => s.t === a.samples[1]!.t) as unknown as { attendance: unknown };
  assert.equal(carried.attendance, "12", "a string attendance was shifted into a longer string");
  assert.equal(out.samples!.length, a.samples.length + b.samples.length, "this box's own sample was dropped");
  assert.equal(out.peakAttendance, rawAt(15) - 500);
  assert.ok(Number.isFinite(out.lastAttendance) && Number.isFinite(out.minOccupancy), "a figure was poisoned");
});

test("an incoming recording placed onto an empty record of this box keeps its own baseline, not this box's", () => {
  const a = { ...boxRecord(0, 0, 0, () => 300), samples: [] };
  const b = { ...boxRecord(5, 10, 7, () => 300), attendanceBaseline: null };
  assert.equal(mergeAttendanceRecord(a, b).record.attendanceBaseline, null);
});

// ── Baselines that cannot both be right ─────────────────────────────────────
//
// Recalculate, Edit times and History's merge in v1.9.3 and v1.9.4 (fixed in
// v1.10.0) wrote an already-baselined value into attendanceBaseline, normally
// 0, and left the samples alone. Aligning on such a record shifts the other
// recording by every entry before its service. Where the two overlap, both
// boxes read one counter, so baseline + sample must agree between them.

test("an import over a record whose baseline disagrees with the other box's is not shifted, and says why", () => {
  // This box's 9am: really baselined at raw 500, but a v1.9.3 Recalculate left 0.
  const corrupted = { ...boxRecord(0, 10, 0, () => 300), attendanceBaseline: 0 };
  const b = boxRecord(5, 15, 7, () => 300); // the archive's box, honestly baselined at 510

  const { record, frames, implausible } = mergeAttendanceRecord(corrupted, b);

  const series = record.samples!.map((s) => (s as { attendance: number }).attendance);
  assert.ok(Math.max(...series) < 100, `the archive's samples were shifted by the whole morning: ${series.join(", ")}`);
  assert.equal(frames, "implausible");
  assert.match(implausible ?? "", /disagree by about 500/);
  assert.equal(record.attendanceBaseline, 0, "this box's baseline is kept as it was");
  assert.equal(mergeAttendanceRecord(boxRecord(0, 10, 0, () => 300), { ...b, attendanceBaseline: 0 }).frames, "implausible", "the archive's side, the same");
});

test("a trimmed or split-saved record that agrees with the other box still aligns", () => {
  // Its daily total ran on hundreds past its last kept sample: a window trim,
  // or a split save in the next service's arrivals. Its baseline is right.
  const trimmed = { ...boxRecord(0, 25, 0, () => 300), totalAttendance: rawAt(25) + 600 };
  const b = boxRecord(10, 30, 7, () => 300);
  assert.equal(mergeAttendanceRecord(trimmed, b).frames, "aligned");
});

test("with no overlap, only the bug's own signature is not aligned on", () => {
  // Baseline equal to its first sample (the value the bug copied in) and a
  // total far above baseline + latest: the shape v1.9.3 left.
  const corrupted = { ...boxRecord(0, 10, 0, () => 300), attendanceBaseline: 0 };
  const later = boxRecord(20, 30, 7, () => 300);
  const { frames, implausible } = mergeAttendanceRecord(corrupted, later);
  assert.equal(frames, "implausible");
  assert.match(implausible ?? "", /this box's record's baseline 0 equals its first sample/);
  // A trimmed record with a real baseline is not that shape.
  const trimmed = { ...boxRecord(0, 10, 0, () => 300), totalAttendance: rawAt(10) + 600 };
  assert.equal(mergeAttendanceRecord(trimmed, later).frames, "aligned");
});

test("an empty record's baseline is no frame: a Recalculate on it then an import shifts nothing", async () => {
  const { recomputeAttendance } = await import("../attendance-aggregate.js");
  const empty = { ...boxRecord(0, 0, 0, () => 300), samples: [], attendanceBaseline: null, totalAttendance: 0 };
  recomputeAttendance(empty as never);
  assert.equal(empty.attendanceBaseline, null, "a recompute of a record with no samples stamped a baseline");
  const withZero = { ...empty, attendanceBaseline: 0 }; // what the old recompute left
  const b = boxRecord(10, 20, 7, () => 300); // baseline 520

  const out = mergeAttendanceRecord(withZero, b).record;

  assert.deepEqual(out.samples!.map((s) => (s as { attendance: number }).attendance), b.samples.map((s) => s.attendance), "shifted onto an empty record's 0");
  assert.equal(out.attendanceBaseline, 520);
});

test("a reading whose stamp will not parse does not decide the check", () => {
  // A trimmed record with a real baseline, no overlap with the other box, and
  // an unreadable sample first that happens to equal its baseline: read as
  // its first sample, it would wear the bug's signature.
  const trimmed = { ...boxRecord(0, 10, 0, () => 300), totalAttendance: rawAt(10) + 400 };
  const bogus = { ...trimmed, samples: [{ t: "bogus", attendance: 500, occupancy: 300 }, ...trimmed.samples] };
  assert.equal(mergeAttendanceRecord(bogus, boxRecord(20, 30, 7, () => 300)).frames, "aligned");
});

test("importing the same archive twice changes nothing, whichever way the check went", () => {
  const corrupted = { ...boxRecord(0, 10, 0, () => 300), attendanceBaseline: 0 };
  const honest = boxRecord(5, 15, 7, (m) => (m === 12 ? 240 : 300));
  // The case that tells: this box honest with a baseline near 0, the archive
  // corrupted to 0. A re-import that paired the archive's readings with the
  // copies the first import took would see two baselines 12 apart and align.
  const fast = (from: number, to: number, skewSec: number, baseline: number) => ({
    ...boxRecord(from, to, skewSec, () => 300),
    attendanceBaseline: baseline,
    samples: Array.from({ length: to - from + 1 }, (_, i) => ({
      t: new Date(T9 + (from + i) * 60_000 + skewSec * 1000).toISOString(),
      attendance: 12 + 50 * (from + i) - (12 + 50 * from),
      occupancy: 300,
    })),
    totalAttendance: 12 + 50 * to,
  });
  const nearZero = fast(0, 20, 0, 12);
  const zeroed = fast(10, 20, 7, 0); // really baselined at 512
  // An archive that is itself two streams unioned (a pre-alignment import, or
  // a History merge): its readings sit 3 seconds apart, so a copy this box took
  // of one is within reach of the next.
  const union = { ...zeroed, samples: [...zeroed.samples, ...fast(10, 20, 10, 0).samples].sort((x, y) => x.t.localeCompare(y.t)) };
  const pairs = [[corrupted, honest], [honest, corrupted], [boxRecord(0, 25, 0, () => 300), honest], [nearZero, zeroed], [nearZero, union]] as const;
  for (const [mine, theirs] of pairs) {
    const once = mergeAttendanceRecord(mine, theirs);
    const twice = mergeAttendanceRecord(once.record, theirs);
    assert.equal(twice.frames, once.frames, "a re-import decided differently");
    assert.deepEqual(twice.record, once.record);
  }
});

test("a merge it will not align still takes the lower room count and the larger daily total", () => {
  const corrupted = { ...boxRecord(0, 10, 0, () => 300), attendanceBaseline: 0 };
  const honest = boxRecord(5, 15, 7, (m) => (m === 12 ? 240 : 300));
  const out = mergeAttendanceRecord(corrupted, honest).record;
  assert.equal(out.minOccupancy, 240);
  assert.equal(out.totalAttendance, rawAt(15));
  // A taper-only archive's stored 0 means "none", as on the aligned path.
  const taper = { ...honest, samples: honest.samples.map((x) => ({ ...x, phase: "post" as const })), minOccupancy: 0 };
  assert.equal(mergeAttendanceRecord(corrupted, taper).record.minOccupancy, 300, "a taper-only record's 0 became the floor");
});

test("a reading whose stamp will not parse is not the latest one either", () => {
  // The bug's signature with no overlap, and an unreadable reading last whose
  // count sits right at the daily total: taken as the latest, it would hide it.
  const corrupted = { ...boxRecord(0, 10, 0, () => 300), attendanceBaseline: 0 };
  const hidden = { ...corrupted, samples: [...corrupted.samples, { t: "bogus", attendance: rawAt(10), occupancy: 300 }] };
  assert.equal(mergeAttendanceRecord(hidden, boxRecord(20, 30, 7, () => 300)).frames, "implausible");
});

test("an archive that comes back from the other box still shows the disagreement", () => {
  // X is honest. Y's baseline is 300 low, re-based by a later edit, so the
  // no-overlap signature cannot see it; only the overlap can.
  const x = boxRecord(0, 10, 0, () => 300);
  const yHonest = boxRecord(5, 15, 7, () => 300);
  const y = { ...yHonest, attendanceBaseline: yHonest.attendanceBaseline - 300 };
  assert.equal(mergeAttendanceRecord(x, y).frames, "implausible");
  // Y takes X's archive first, so Y's record now holds copies of X's readings;
  // then X takes Y's archive back.
  const yAfter = mergeAttendanceRecord(y, x).record;
  const back = mergeAttendanceRecord(x, yAfter);
  assert.equal(back.frames, "implausible", "the copies hid X's own evidence");
  assert.equal(back.record.attendanceBaseline, 500, "X's baseline was moved");
});

// ── Records an import joined without aligning ───────────────────────────────

test("a join it would not align marks the record, and the mark is never aligned on again", () => {
  // X honest; Y's baseline 300 low after a later edit re-based it.
  const x = boxRecord(0, 10, 0, () => 300);
  const yHonest = boxRecord(5, 15, 7, () => 300);
  const y = { ...yHonest, attendanceBaseline: yHonest.attendanceBaseline - 300 };
  const x1 = mergeAttendanceRecord(x, y);
  assert.equal(x1.record.attendanceUnaligned, true);
  // Y takes X's record, then X takes Y's back: every stamp is now shared.
  const y1 = mergeAttendanceRecord(y, x1.record);
  assert.equal(y1.frames, "implausible");
  const x2 = mergeAttendanceRecord(x1.record, y1.record);
  assert.equal(x2.frames, "implausible", "two machines that exchanged archives aligned on the wrong baseline");
  assert.equal(x2.record.attendanceBaseline, x.attendanceBaseline);
  assert.deepEqual(mergeAttendanceRecord(x2.record, y1.record).record, x2.record);
});

// A null baseline says the samples are raw counts. These are not (they start
// at 0 where this box read 510), and the overlap shows it: joined as stored.
test("a no-baseline side whose counts are not raw is marked, and importing it again changes nothing", () => {
  const a = boxRecord(0, 10, 0, () => 300);
  const b = { ...boxRecord(5, 15, 7, () => 300), attendanceBaseline: null };
  const once = mergeAttendanceRecord(a, b);
  assert.equal(once.frames, "implausible");
  assert.equal(once.record.attendanceUnaligned, true);
  assert.deepEqual(mergeAttendanceRecord(once.record, b).record, once.record);
});

test("a third box that reveals a disagreement only marks the record; no sample or figure moves", () => {
  const here = boxRecord(0, 20, 0, () => 300);
  const a = boxRecord(2, 8, 7, () => 300);
  const bRebased = boxRecord(12, 18, 11, () => 300);
  const b = { ...bRebased, attendanceBaseline: bRebased.attendanceBaseline - 300 };
  const r1 = mergeAttendanceRecord(here, a).record;
  const r2 = mergeAttendanceRecord(r1, b).record;
  const r3 = mergeAttendanceRecord(r2, a).record;
  const unmarked = ({ attendanceUnaligned: _mark, ...rest }: typeof r3) => rest;
  assert.deepEqual(unmarked(r3), unmarked(r2));
});

test("importing the same archive twice changes nothing, over many generated pairs", () => {
  // Deterministic: one seed, so a failure names the same case every run.
  // Records as two boxes write them (honest), as v1.9.3 left them (zero), and
  // re-based wrong by a later edit; half the archives are two streams unioned.
  let st = 1n;
  const rnd = () => {
    st = (st * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return Number(st >> 11n) / 2 ** 53;
  };
  const ri = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  for (let i = 0; i < 1000; i++) {
    const start = ri(0, 600);
    const rate = ri(1, 6);
    const raw = (m: number) => start + rate * m;
    const make = () => {
      const from = ri(0, 60);
      const to = from + ri(2, 40);
      const skew = ri(0, 29_999);
      const base = raw(from);
      const mode = ri(0, 3);
      const samples = Array.from({ length: to - from + 1 }, (_, k) => {
        const m = from + k;
        const phase: "pre" | "post" | undefined = rnd() < 0.1 ? "post" : rnd() < 0.1 ? "pre" : undefined;
        return { t: new Date(T9 + m * 30_000 + skew).toISOString(), attendance: raw(m) - base, occupancy: ri(100, 400), ...(phase ? { phase } : {}) };
      });
      return {
        attendanceBaseline: mode === 2 ? 0 : mode === 3 ? base - ri(100, 400) : base,
        samples,
        totalAttendance: raw(to) + (rnd() < 0.3 ? ri(0, 300) : 0),
        peakAttendance: Math.max(0, ...samples.filter((x) => !x.phase).map((x) => x.attendance)),
        peakOccupancy: 400,
        minOccupancy: 100,
        lastAttendance: samples[samples.length - 1]!.attendance,
        lastOccupancy: samples[samples.length - 1]!.occupancy,
      };
    };
    const here = make();
    let archive = make();
    if (rnd() < 0.5) archive = mergeAttendanceRecord(archive, make()).record as typeof archive;
    for (const [mine, theirs] of [[here, archive], [archive, here]]) {
      const once = mergeAttendanceRecord(mine, theirs);
      const twice = mergeAttendanceRecord(once.record, theirs);
      assert.equal(twice.frames, once.frames, `case ${i}: a re-import decided differently`);
      assert.deepEqual(twice.record, once.record, `case ${i}`);
    }
  }
});

// Either way round, an import keeps every raw count recoverable: raw =
// sample + baseline, a null baseline meaning the samples are raw. A record with
// no baseline is the raw frame, so the other side is converted to raw counts.
// A marked record is the one case it cannot promise: the pair joins as stored
// and stays marked. The figures are taken over the one frame, and the
// Recalculate an operator runs next loses nothing either.
test("an import keeps both sides' raw counts recoverable, either way round", () => {
  type AttendanceIn = Parameters<typeof mergeAttendanceRecord>[0];
  const raws = (r: AttendanceIn) =>
    Object.fromEntries((r.samples ?? []).map((s) => [s.t, s.attendance + ((r.attendanceBaseline as number | null) ?? 0)]));
  const legacy = (r: ReturnType<typeof boxRecord>) => ({
    ...r,
    attendanceBaseline: null,
    samples: r.samples.map((s) => ({ ...s, attendance: s.attendance + r.attendanceBaseline })),
    peakAttendance: r.peakAttendance + r.attendanceBaseline,
    lastAttendance: r.lastAttendance + r.attendanceBaseline,
  });
  const pairs: [string, () => [AttendanceIn, AttendanceIn], boolean][] = [
    ["no baseline (earlier) + a numeric one", () => [legacy(boxRecord(0, 5, 0, () => 300)), boxRecord(10, 15, 7, () => 300)], false],
    ["no baseline (later) + a numeric one", () => [legacy(boxRecord(10, 15, 7, () => 300)), boxRecord(0, 5, 0, () => 300)], false],
    ["no baseline on either", () => [legacy(boxRecord(0, 5, 0, () => 300)), legacy(boxRecord(10, 15, 7, () => 300))], false],
    ["marked + a numeric one", () => [{ ...boxRecord(0, 5, 0, () => 300), attendanceUnaligned: true as const }, boxRecord(10, 15, 7, () => 300)], true],
  ];
  const stored = (r: AttendanceIn) => Object.fromEntries((r.samples ?? []).map((s) => [s.t, s.attendance]));
  for (const [name, make, markedAfter] of pairs) {
    const [a, b] = make();
    const read = markedAfter ? stored : raws;
    const expected = { ...read(a), ...read(b) };
    for (const [dir, mine, theirs] of [["A into B", b, a], ["B into A", a, b]] as const) {
      const { record } = mergeAttendanceRecord(structuredClone(mine), structuredClone(theirs));
      assert.deepEqual(read(record), expected, `${name}, ${dir}: raw counts lost`);
      assert.equal(record.attendanceUnaligned === true, markedAfter, `${name}, ${dir}: marked ${record.attendanceUnaligned}`);
      if (!markedAfter) {
        assert.equal(record.peakAttendance, rawAt(15), `${name}, ${dir}: peak taken across frames`);
      }
      const recalced = structuredClone(record) as unknown as ServiceAttendance;
      recomputeAttendance(recalced);
      assert.deepEqual(read(recalced as never), expected, `${name}, ${dir}: Recalculate lost raw counts`);
    }
  }
});

test("importing a legacy archive twice changes nothing", () => {
  const mine = boxRecord(0, 10, 0, () => 300);
  const b = boxRecord(5, 15, 7, () => 300);
  const theirs = { ...b, attendanceBaseline: null, samples: b.samples.map((s) => ({ ...s, attendance: s.attendance + b.attendanceBaseline })) };
  const once = mergeAttendanceRecord(structuredClone(mine), structuredClone(theirs));
  const twice = mergeAttendanceRecord(structuredClone(once.record), structuredClone(theirs));
  assert.deepEqual(twice.record, once.record);
});

// The figures over a join with a legacy record are taken in one frame, the raw
// one: the later box's raw 530 is the peak, not this box's raw 510 standing
// beside the other box's re-based 10.
test("the figures over a join with a legacy record are taken in one frame", () => {
  const b = boxRecord(0, 5, 0, () => 300);
  const legacy = { ...b, attendanceBaseline: null, samples: b.samples.map((s) => ({ ...s, attendance: s.attendance + b.attendanceBaseline })), peakAttendance: rawAt(5), lastAttendance: rawAt(5) };
  for (const [mine, theirs] of [[legacy, boxRecord(10, 15, 7, () => 300)], [boxRecord(10, 15, 7, () => 300), legacy]] as const) {
    const { record } = mergeAttendanceRecord(structuredClone(mine), structuredClone(theirs));
    assert.equal(record.peakAttendance, rawAt(15), "peak taken across frames");
    assert.equal(record.lastAttendance, rawAt(15), "last taken across frames");
  }
});

// A baseline that is present but not a number says nothing about a frame: the
// pair joins as stored, the result is marked and keeps this box's baseline, and
// importing the same archive again changes nothing.
test("an import whose baseline is not a number joins as stored, marked, and importing it again changes nothing", () => {
  const mine = boxRecord(0, 10, 0, () => 300);
  const theirs = { ...boxRecord(5, 15, 7, () => 300), attendanceBaseline: "520" as unknown as number };
  const once = mergeAttendanceRecord(structuredClone(mine), structuredClone(theirs));
  assert.equal(once.frames, "unknown");
  assert.equal(once.record.attendanceUnaligned, true, "a join across an unknown frame was not marked");
  assert.equal(once.record.attendanceBaseline, mine.attendanceBaseline, "this box's baseline was not kept");
  const twice = mergeAttendanceRecord(structuredClone(once.record), structuredClone(theirs));
  assert.deepEqual(twice.record, once.record);
});

// ── Order and numbering across two machines ──
//
// Each machine numbers its own items, so an import sorting the union by
// `sequence` sorted two schemes against each other and kept both: items came
// out of order, and two runs of one item could both be numbered 2. History's
// own merge already renumbered by start time; both now use mergeRunsInTimeOrder.

const at = (m: number) => `2026-07-26T09:${String(m).padStart(2, "0")}:00.000Z`;

test("an import merge puts the runs in time order and numbers them once", () => {
  // This box missed the opening; theirs caught everything and numbers from 0.
  const mine = {
    items: [
      { itemId: "A", sequence: 0, startedAt: at(10) },
      { itemId: "B", sequence: 1, startedAt: at(20) },
      { itemId: "A", sequence: 2, startedAt: at(30) },
    ],
  };
  const theirs = {
    items: [
      { itemId: "pre", sequence: 0, startedAt: at(0) },
      { itemId: "A", sequence: 1, startedAt: at(10) },
      { itemId: "B", sequence: 2, startedAt: at(20) },
      { itemId: "A", sequence: 3, startedAt: at(30) },
      { itemId: "A", sequence: 4, startedAt: at(40) },
    ],
  };
  for (const out of [mergeSplRecord(mine, theirs).record, mergeTimelineRecord(mine, theirs).record]) {
    assert.deepEqual(
      out.items!.map((i) => `${i.itemId}#${String(i.sequence)}`),
      ["pre#0", "A#1", "B#2", "A#3", "A#4"],
    );
  }
});

test("a run whose start cannot be read sorts after the rest, and the inputs are left as they were", () => {
  const mine = { items: [{ itemId: "x", sequence: 0, startedAt: "garbage" }, { itemId: "B", sequence: 1, startedAt: at(20) }] };
  const theirs = { items: [{ itemId: "A", sequence: 0, startedAt: at(10) }] };
  const before = structuredClone({ mine, theirs });
  const out = mergeTimelineRecord(mine, theirs).record;
  assert.deepEqual(out.items!.map((i) => `${i.itemId}#${String(i.sequence)}`), ["A#0", "B#1", "x#2"]);
  assert.deepEqual({ mine, theirs }, before, "the archive's records are compared again after a merge");
});

test("a correction follows its run through the renumbering", () => {
  const mine = { items: [{ itemId: "B", sequence: 0, startedAt: at(20) }] };
  const theirs = {
    items: [{ itemId: "A", sequence: 7, startedAt: at(10) }],
    itemTimeEdits: [{ itemId: "A", sequence: 7, endedAt: at(15), editedAt: "y" }],
  };
  const { record } = mergeTimelineRecord(mine, theirs);
  assert.deepEqual(record.itemTimeEdits?.map((e) => `${e.itemId}#${String(e.sequence)}`), ["A#0"]);
});

// ── Two primary readings ──
//
// An item's maxSpl, leqSpl and sampleCount are its record's metricKey reading,
// and History reads them as that metric when `metrics` lacks it. Merged from a
// machine set to Peak into one set to LAeq, a taken run showed its Peak as LAeq.

test("a run taken from a machine with another primary reading is read in this record's", () => {
  const mine = { metricKey: "LAeq", items: [{ itemId: "A", sequence: 0, startedAt: at(10), maxSpl: 85, leqSpl: 80, sampleCount: 60, metrics: { LAeq: { max: 85, avg: null, leq: 80, count: 60 } } }] };
  const theirs = {
    metricKey: "Peak",
    items: [
      { itemId: "B", sequence: 0, startedAt: at(20), maxSpl: 110, leqSpl: 99, sampleCount: 30, metrics: { Peak: { max: 110, avg: null, leq: 99, count: 30 }, LAeq: { max: 88, avg: null, leq: 82, count: 30 } } },
      // Older than per-metric stats: the Peak reading is only in the single fields.
      { itemId: "C", sequence: 1, startedAt: at(30), maxSpl: 112, leqSpl: 100, sampleCount: 20, metrics: {} as Record<string, never> },
    ],
  };
  const { record, withoutPrimaryReading } = mergeSplRecord(mine, theirs);
  assert.equal(record.metricKey, "LAeq");
  const [a, b, c] = record.items as unknown as { maxSpl: number | null; leqSpl: number | null; sampleCount: number; metrics: Record<string, { max: number | null }> }[];
  assert.deepEqual([a!.maxSpl, a!.leqSpl, a!.sampleCount], [85, 80, 60], "this box's run untouched");
  assert.deepEqual([b!.maxSpl, b!.leqSpl, b!.sampleCount], [88, 82, 30], "B read as LAeq, not its Peak");
  assert.deepEqual([c!.maxSpl, c!.leqSpl, c!.sampleCount], [null, null, 0], "C never read LAeq");
  assert.equal(c!.metrics.Peak!.max, 112, "C's Peak is kept, under its own name");
  assert.equal(withoutPrimaryReading, 1);
});

test("CSV merge matches a row an earlier merge cut to the header's width against its glued original", () => {
  const head = encodeRow(["at", "id", "item", "db"]);
  // An old torn write glued the next row onto this one: six cells under four.
  const glued = head + "2026-10-02T09:00:01.000Z,i1,So2026-10-02T09:00:02.000Z,i1,Song,81\n";
  const cut = head + encodeRow(["2026-10-02T09:00:01.000Z", "i1", "So2026-10-02T09:00:02.000Z", "i1"]);
  assert.equal(parseRows(mergeCsv(cut, glued, parseRows, encodeRow) as string).length, 2, "re-importing the pre-merge archive adds no row");
  assert.equal(parseRows(mergeCsv(glued, cut, parseRows, encodeRow) as string).length, 2, "and the other way round");
});
