// POST /api/rosstalk/send answers what is wrong with the request: an id no
// target has is a 404, as it is for PATCH, DELETE and test of the same id; a
// command the target cannot take is a 400.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("rosstalk-send-status-", { home: true });

const { rosstalkRoutes } = await import("./rosstalk-routes.js");
const { callRoute } = await import("./route-harness.js");
const { rosstalkManager } = await import("../rosstalk-manager.js");

// A created target keeps a connection retry alive, which holds the process open.
after(() => rosstalkManager.stopAll());

const send = (body: unknown) => callRoute(rosstalkRoutes, "/api/rosstalk/send", { method: "POST", body });

describe("POST /api/rosstalk/send", () => {
  it("answers 404 for a target id that does not exist, like the routes beside it", async () => {
    const missing = "no-such-target";
    const sent = await send({ targetId: missing, raw: "CC 1:1" });
    assert.equal(sent.status, 404, sent.body);
    const patched = await callRoute(rosstalkRoutes, `/api/rosstalk/targets/${missing}`, { method: "PATCH", body: { name: "x" } });
    assert.equal(patched.status, 404, "the sibling route no longer answers 404, so this test compares against nothing");
  });

  it("still answers 400 for a command the target cannot take", async () => {
    const created = await callRoute(rosstalkRoutes, "/api/rosstalk/targets", { method: "POST", body: { name: "Switcher" } });
    assert.equal(created.status, 201, created.body);
    const targetId = (created.json as { id: string }).id;
    const out = await send({ targetId, commandId: "not-a-command" });
    assert.equal(out.status, 400, out.body);
  });
});
