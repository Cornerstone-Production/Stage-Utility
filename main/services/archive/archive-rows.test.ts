// archive-rows.test.ts — the order every reader of the raw layer walks rows in.

import assert from "node:assert/strict";
import { test } from "node:test";

import { rowsByTime, type ArchiveRow } from "./archive-rows.js";

const at = (s: number) => new Date(Date.UTC(2026, 8, 27, 11, 0, s)).toISOString();
const r = (id: string, stamp: string): ArchiveRow => ({ at: stamp, id });

test("a row with an unreadable stamp stays after the row it was written after", () => {
  // The old comparator answered 0 for any pair holding the bad stamp, which is
  // not an order: the engine's sort left the readable rows around it unsorted.
  const rows = [r("a", at(5)), r("bad", "2026-09-27T11:0"), r("c", at(1)), r("d", at(2))];
  assert.deepEqual(rowsByTime(rows).map((x) => x.id), ["c", "d", "a", "bad"]);
});

test("unreadable stamps before any readable one stay first, in file order", () => {
  const rows = [r("x", ""), r("y", "nope"), r("b", at(2)), r("a", at(1))];
  assert.deepEqual(rowsByTime(rows).map((x) => x.id), ["x", "y", "a", "b"]);
});

test("rows with one stamp keep the order they were given", () => {
  const rows = [r("1", at(3)), r("2", at(3)), r("3", at(1)), r("4", at(3))];
  assert.deepEqual(rowsByTime(rows).map((x) => x.id), ["3", "1", "2", "4"]);
});
