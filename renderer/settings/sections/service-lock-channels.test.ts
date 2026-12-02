// The Advanced page re-reads the update lock when a fact the server's lock depends
// on changes, and only then. The server's lock is service-activity.ts, which asks
// live-service-gate.ts serviceRunning: so does the pco:live fact here, or a service
// passing SERVICE END unlocks the server and leaves the page saying it is locked.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { LOCK_CHANNELS } from "./service-lock-channels.js";

const fact = (channel: string, payload: unknown) => {
  const entry = LOCK_CHANNELS.find(([ch]) => ch === channel);
  assert.ok(entry, `no lock fact for ${channel}`);
  return entry[1](payload);
};

const RUNNING = { mode: "item", currentItemId: "benediction", serviceEnded: false };

describe("the update lock's pco:live fact", () => {
  test("changes when Live passes SERVICE END, which unlocks the server", () => {
    assert.notEqual(fact("pco:live", { ...RUNNING, serviceEnded: true }), fact("pco:live", RUNNING), "passing SERVICE END re-read nothing");
  });

  test("a running item is the locking fact; a countdown, nothing, and an unheard channel are not", () => {
    assert.equal(fact("pco:live", RUNNING), true);
    assert.equal(fact("pco:live", { mode: "preservice", currentItemId: null }), false);
    assert.equal(fact("pco:live", { mode: "none", currentItemId: null }), false);
    assert.equal(fact("pco:live", null), false);
  });
});
