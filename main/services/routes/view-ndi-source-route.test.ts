// PATCH /api/views/:id {ndiSource}: a source name is one line of at most
// MAX_NDI_SOURCE characters. It is carried in /api/state, so an unbounded one went
// out in every broadcast to every screen. A name already stored saves back as it is.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-view-ndi-source-");
const { MAX_NDI_SOURCE } = await import("../../types/views.js");

const id = "v1";
const patch = (ndiSource: unknown) => callRoute(viewRoutes, `/api/views/${id}`, { method: "PATCH", body: { ndiSource } });
const stored = () => stageController.getViews().find((v) => v.id === id)?.ndiSource;
const refusal = { error: `body.ndiSource must be one line of at most ${MAX_NDI_SOURCE} characters` };

describe("PATCH /api/views/:id ndiSource", () => {
  it("takes a source at the limit, and null to clear it", async () => {
    assert.equal((await patch("S".repeat(MAX_NDI_SOURCE))).status, 200);
    assert.equal(stored(), "S".repeat(MAX_NDI_SOURCE));
    assert.equal((await patch(null)).status, 200);
    assert.equal(stored(), null);
  });

  for (const [label, v] of [["over the limit", "S".repeat(MAX_NDI_SOURCE + 1)], ["a line break", "CAM (A)\nB"], ["a text-direction override", "CAM‮"]] as const) {
    it(`refuses one with ${label} and keeps the source it had`, async () => {
      await patch("CAM (A)");
      const out = await patch(v);
      assert.equal(out.status, 400);
      assert.deepEqual(out.json, refusal);
      assert.equal(stored(), "CAM (A)");
    });
  }
});
