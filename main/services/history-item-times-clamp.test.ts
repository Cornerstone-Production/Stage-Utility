// A start-only correction that the window clamp leaves on or past the item's own
// end is dropped, not kept as a 0:00 "edited" row.
//
// clampItemTimeEdits judged only an edit's OWN end. A correction that set just
// a start had no end to judge, so when a trimmed window pulled that start onto
// (or past) the end the item itself recorded, the edit survived and the item
// read as zero seconds long, marked edited.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { clampItemTimeEdits } from "./history-item-times.js";
import type { ServiceTimeline } from "../types/history.js";

const T = (m: number) => `2026-10-04T14:${String(m).padStart(2, "0")}:00.000Z`;

function record(edit: { startedAt?: string; endedAt?: string }, window: { startedAt: string; endedAt: string }): ServiceTimeline {
  return {
    serviceKey: "k",
    serviceDate: "2026-10-04",
    ...window,
    items: [{ itemId: "i1", title: "Song", sequence: 1, plannedLengthSec: null, startedAt: T(0), endedAt: T(10), actualDurationSec: 600 }],
    itemTimeEdits: [{ itemId: "i1", sequence: 1, ...edit, editedAt: T(59) }],
  } as unknown as ServiceTimeline;
}

test("a start-only correction clamped onto the item's end is dropped", () => {
  // The window now begins at 14:10, so the corrected start 14:03 is pulled up to
  // 14:10 — exactly where the item ends.
  const out = clampItemTimeEdits(record({ startedAt: T(3) }, { startedAt: T(10), endedAt: T(30) }));
  assert.deepEqual(out.edits, []);
  assert.equal(out.orphaned.length, 1);
});

test("a start-only correction clamped past the item's end is dropped", () => {
  const out = clampItemTimeEdits(record({ startedAt: T(3) }, { startedAt: T(12), endedAt: T(30) }));
  assert.deepEqual(out.edits, []);
  assert.equal(out.orphaned.length, 1);
});

test("a start-only correction that still leaves the item some length is kept", () => {
  const out = clampItemTimeEdits(record({ startedAt: T(3) }, { startedAt: T(5), endedAt: T(30) }));
  assert.equal(out.edits.length, 1);
  assert.equal(out.edits[0].startedAt, T(5));
  assert.deepEqual(out.orphaned, []);
});

test("a correction of the end alone is still judged against the item's own start", () => {
  const out = clampItemTimeEdits(record({ endedAt: T(20) }, { startedAt: T(0), endedAt: T(15) }));
  assert.equal(out.edits[0].endedAt, T(15));
  assert.deepEqual(out.orphaned, []);
});
