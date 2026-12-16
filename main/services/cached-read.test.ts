// CachedRead: one read shared while out, and an invalidate no read already out can undo.
// The callers' own tests (companion-api, cue-states) cover the shared read and the
// discarded one; this covers the bound on how often a caller re-reads.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CachedRead } from "./cached-read.js";

describe("CachedRead", () => {
  test("a cache invalidated during every read still answers, after one fresh read", { timeout: 2000 }, async () => {
    let reads = 0;
    const cache: CachedRead<number> = new CachedRead({
      ttlMs: 60_000,
      read: async () => {
        reads++;
        // A real read waits on I/O; without a turn of the event loop an unbounded
        // retry would starve the test's own timeout instead of failing it.
        await new Promise((resolve) => setImmediate(resolve));
        cache.invalidate();
        return reads;
      },
    });
    const { value } = await cache.get();
    assert.equal(value, 2, "the caller was given the read from before the invalidate, or never answered");
    assert.equal(reads, 2);
  });

  test("an answer is as old as the start of its read, not the end", async () => {
    // A read that takes four seconds under a five second ttl was kept five more
    // seconds from the moment it landed, so a caller was served values up to nine
    // seconds old.
    let clock = 0;
    let reads = 0;
    const cache = new CachedRead<number>({
      ttlMs: 5000,
      now: () => clock,
      read: async () => {
        reads++;
        clock += 4000;
        return reads;
      },
    });
    assert.equal((await cache.get()).value, 1);
    clock = 6000;
    assert.equal((await cache.get()).value, 2, "a read begun six seconds ago was served under a five second ttl");
  });
});
