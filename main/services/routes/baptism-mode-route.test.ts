// POST /api/baptism/mode takes "grouped" or "per-person" and refuses anything else:
// a typo ("Grouped") during a service must not flip the timer to per-person.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-baptism-mode-", { home: true });

const { historyRoutes } = await import("./history-routes.js");
const { callRoute } = await import("./route-harness.js");
const { baptismTimerService } = await import("../baptism-timer-service.js");

const post = (body: unknown) => callRoute(historyRoutes, "/api/baptism/mode", { method: "POST", body });

describe("POST /api/baptism/mode", () => {
  it("sets each mode it is given", async () => {
    for (const mode of ["grouped", "per-person", "grouped"] as const) {
      const out = await post({ mode });
      assert.equal(out.status, 200);
      assert.equal(baptismTimerService.getState().mode, mode);
    }
  });

  for (const mode of ["Grouped", "bogus", "", null, undefined, 1]) {
    it(`refuses ${JSON.stringify(mode)} and leaves the mode as it was`, async () => {
      await post({ mode: "grouped" });
      const out = await post({ mode });
      assert.equal(out.status, 400);
      assert.deepEqual(out.json, { error: "body.mode must be one of per-person, grouped" });
      assert.equal(baptismTimerService.getState().mode, "grouped");
    });
  }
});
