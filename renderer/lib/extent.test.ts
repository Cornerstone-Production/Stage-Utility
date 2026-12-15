import assert from "node:assert/strict";
import { test } from "node:test";

import { maxOf, minOf } from "./extent.js";

test("minOf and maxOf agree with Math.min and Math.max", () => {
  const v = [3, -1, 7, 2];
  assert.equal(minOf(v), Math.min(...v));
  assert.equal(maxOf(v), Math.max(...v));
});

test("an empty list gives the same infinities", () => {
  assert.equal(minOf([]), Infinity);
  assert.equal(maxOf([]), -Infinity);
});

test("a list too long to spread is still measured", () => {
  const v = Array.from({ length: 300_000 }, (_, i) => i);
  assert.equal(minOf(v), 0);
  assert.equal(maxOf(v), 299_999);
});
