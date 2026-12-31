// goneTypes: only a list that has been read can say a saved service type is gone from it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { goneTypes } from "./pco-options.js";

const LISTED = [{ id: "st1" }, { id: "st2" }];

test("a list not read yet, failed or without Planning Center (null) calls nothing gone", () => {
  assert.deepEqual(goneTypes(["99"], null), []);
});

test("a list that was read and is empty calls every saved type gone", () => {
  assert.deepEqual(goneTypes(["99"], []), [{ id: "99", name: "99 (not in Planning Center)" }]);
});

test("a saved type the list has is not gone, one it lacks is, once however often it is saved", () => {
  assert.deepEqual(goneTypes(["st1", "99", "99"], LISTED), [{ id: "99", name: "99 (not in Planning Center)" }]);
});
