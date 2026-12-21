// The saved allowlist keeps ids of service types Planning Center no longer
// lists. Comparing list LENGTHS treated [A, gone, B] as "all three on" and
// sent [] (all active), switching C on untouched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { nextAllowedTypes } from "./plan-allowed-types.js";

const listed = [{ id: "A" }, { id: "B" }, { id: "C" }];

test("a stale saved id does not make turning one type on look like all on", () => {
  assert.deepEqual(nextAllowedTypes(["A", "gone"], listed, "B", true), ["A", "gone", "B"]);
});

test("a stale saved id does not stop a real all-on from normalizing to all active", () => {
  assert.deepEqual(nextAllowedTypes(["A", "gone", "B"], listed, "C", true), []);
});

test("without stale ids: turning the last type on normalizes, an earlier one does not", () => {
  assert.deepEqual(nextAllowedTypes(["A", "B"], listed, "C", true), []);
  assert.deepEqual(nextAllowedTypes(["A"], listed, "B", true), ["A", "B"]);
});

test("from all active, switching one off lists the others; switching off removes the id", () => {
  assert.deepEqual(nextAllowedTypes([], listed, "B", false), ["A", "C"]);
  assert.deepEqual(nextAllowedTypes(["A", "B"], listed, "B", false), ["A"]);
});

test("an id already in the list is not added twice, and a saved duplicate is collapsed", () => {
  assert.deepEqual(nextAllowedTypes(["A"], listed, "A", true), ["A"]);
  assert.deepEqual(nextAllowedTypes(["A", "A", "B"], listed, "C", false), ["A", "B"]);
  assert.deepEqual(nextAllowedTypes(["A", "A", "B"], listed, "B", false), ["A"]);
});
