// A plan id that names an inherited member of Object is not a stored plan.
//
// get() looked the request's planId up on a plain object, so
// GET /api/baptism/triggers?planId=constructor found Object's own constructor
// function and answered 200 with an empty body instead of "no triggers".

import assert from "node:assert/strict";
import { it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-baptism-proto-");
const { baptismTriggersStore } = await import("./baptism-triggers-store.js");

it("an inherited Object member is not a stored plan", async () => {
  for (const key of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
    assert.equal(await baptismTriggersStore.get(key), null, key);
  }
});

it("a stored plan is still found", async () => {
  const t = { testimonyItemId: "a", baptismItemId: null };
  await baptismTriggersStore.set("plan-1", t);
  assert.deepEqual(await baptismTriggersStore.get("plan-1"), t);
  assert.equal(await baptismTriggersStore.get("plan-2"), null);
});
