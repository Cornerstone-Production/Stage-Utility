import assert from "node:assert/strict";
import { test } from "node:test";

import { nextRetryDelay, withJitter } from "./retry-delay.js";

test("starts at first, doubles, and stops at max", () => {
  const seen: number[] = [];
  let d = 0;
  for (let i = 0; i < 6; i++) seen.push((d = nextRetryDelay(d, 2000, 30_000)));
  assert.deepEqual(seen, [2000, 4000, 8000, 16_000, 30_000, 30_000]);
});

test("jitter shortens a delay by up to half, never lengthens it, and stays whole", () => {
  assert.equal(withJitter(30_000, () => 0), 30_000);
  assert.equal(withJitter(30_000, () => 0.5), 22_500);
  assert.equal(withJitter(30_000, () => 0.999_999), 15_001);
  assert.equal(withJitter(1001, () => 0.5), 751);
});
