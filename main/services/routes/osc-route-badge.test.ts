// An OSC target edit through the route leaves the "osc" row current by the time
// the route answers. The route used to call refreshOscSummary itself; the target
// list's own announcement ("osc:targets-changed") answers it now, so this pins
// the outcome and not who does it.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-osc-badge-", { home: true });

const { integrationManager } = await import("../integration-manager.js");
const { integrationRoutes } = await import("./integration-routes.js");
const { callRoute } = await import("./route-harness.js");
const { oscManager } = await import("../osc-manager.js");
const { rosstalkManager } = await import("../rosstalk-manager.js");

// init() starts every integration and is not needed: all it does for this is
// register the one listener below, which is copied from it.
const { addBroadcastListener } = await import("../broadcaster.js");
const manager = integrationManager as unknown as { onSetupListChanged(channel: string): void };
addBroadcastListener((channel) => manager.onSetupListChanged(channel));

// Seeded, as init() would have: the row the summary writes to.
(integrationManager as unknown as { states: Map<string, unknown> }).states.set("osc", {
  id: "osc", enabled: true, connection: "disconnected", message: null, config: {},
});

after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

const osc = () => integrationManager.getStates().find((s) => s.id === "osc");

describe("the osc row after a target edit", () => {
  let id = "";

  it("a new target is counted by the time the route answers", async () => {
    const r = await callRoute(integrationRoutes, "/api/osc/targets", { method: "POST", body: { name: "A" } });
    assert.equal(r.status, 201, r.body);
    id = (r.json as { id: string }[]).at(-1)!.id;
    assert.deepEqual([osc()?.connection, osc()?.message], ["connected", "1 target(s) active"]);
  });

  it("switching it off is read straight after", async () => {
    const r = await callRoute(integrationRoutes, `/api/osc/targets/${id}`, { method: "PATCH", body: { enabled: false } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual([osc()?.connection, osc()?.message], ["disconnected", "1 target(s)"]);
  });

  it("removing the last target clears the message", async () => {
    const r = await callRoute(integrationRoutes, `/api/osc/targets/${id}`, { method: "DELETE" });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual([osc()?.connection, osc()?.message], ["disconnected", null]);
  });
});
