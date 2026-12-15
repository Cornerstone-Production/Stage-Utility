// PATCH /api/views/:id takes `slotsLayout` as null, or an object whose
// displayWidthIn is a positive number, never an array.
//
// The route used to accept any `typeof "object"`, which an array is, so a list
// was stored where a layout belongs. A restore of views.json holds the field to
// the same predicate (isSlotsLayoutValue); this is the route's half.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-slotslayout-route-");

describe("PATCH /api/views/:id — slotsLayout", () => {
  it("refuses an array and stores nothing", async () => {
    const r = await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { slotsLayout: [1, 2] } });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal(Array.isArray(stageController.getState().views.find((v) => v.id === "v1")?.slotsLayout), false);
  });

  it("refuses an array beside a good field, with a 400 that says why, and writes neither", async () => {
    const r = await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { name: "Renamed", slotsLayout: [1, 2] } });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match((r.json as { error: string }).error, /slotsLayout/);
    assert.equal(stageController.getState().views.find((v) => v.id === "v1")?.name, "Mic board", "the good half was applied");
  });

  // Each of these answered 200 and turned the screen's alignment off.
  for (const [what, slotsLayout] of [
    ["an empty object", {}],
    ["a width that is text", { displayWidthIn: "30" }],
    ["a width of 0", { displayWidthIn: 0 }],
    ["a column width that is text", { displayWidthIn: 30, columnWidthIn: "3.8" }],
  ] as [string, unknown][]) {
    it(`refuses ${what} and keeps the width it had`, async () => {
      await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { slotsLayout: { displayWidthIn: 30 } } });
      const r = await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { slotsLayout } });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.match((r.json as { error: string }).error, /displayWidthIn is a positive number/);
      assert.deepEqual(stageController.getState().views.find((v) => v.id === "v1")?.slotsLayout, { displayWidthIn: 30 });
    });
  }

  it("still takes null", async () => {
    const r = await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { slotsLayout: null } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });
});
