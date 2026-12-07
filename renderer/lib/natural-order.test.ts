import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { naturalCompare } from "./natural-order.js";

describe("naturalCompare", () => {
  test("counts the numbers in a name, case-blind", () => {
    assert.deepEqual(["SDI 10", "sdi 2", "SDI 1"].sort(naturalCompare), ["SDI 1", "sdi 2", "SDI 10"]);
  });

  test("names the collator calls equal fall back to code-unit order, whatever order they came in", () => {
    assert.deepEqual(["a", "A"].sort(naturalCompare), ["A", "a"]);
    assert.deepEqual(["A", "a"].sort(naturalCompare), ["A", "a"]);
    assert.equal(naturalCompare("a", "a"), 0);
  });

  test("tiebreak: false leaves them equal, for a caller with its own tiebreak", () => {
    assert.equal(naturalCompare("a", "A", { tiebreak: false }), 0);
    assert.ok(naturalCompare("x 2", "X 10", { tiebreak: false }) < 0);
  });
});
