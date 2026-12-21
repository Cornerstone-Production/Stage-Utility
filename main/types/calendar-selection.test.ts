// isSelectionList — the check on a view's calendar sources and tags, from a
// request body or a restored views.json.

import assert from "node:assert/strict";
import { test } from "node:test";

import { isSelectionList } from "./calendar.js";

test("a list of { id, name } strings is a selection list, the empty list included", () => {
  assert.equal(isSelectionList([{ id: "cal-1", name: "Main" }, { id: "cal-2", name: "Youth", extra: 1 }]), true);
  assert.equal(isSelectionList([]), true);
});

test("anything else is not", () => {
  for (const bad of [null, "cal-1", { id: "cal-1", name: "Main" }, [null], ["cal-1"], [{ id: 1, name: "Main" }], [{ id: "cal-1" }], [[]]]) {
    assert.equal(isSelectionList(bad), false, JSON.stringify(bad));
  }
});
