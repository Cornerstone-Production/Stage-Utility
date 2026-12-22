// A view field sent malformed is refused naming it, never dropped.
//
// PATCH /api/views/:id read `kind`, `surface`, `ndiSource`, `serviceCueLayoutId`
// (and the older `scriptViewLayoutId`) and `hideChrome` only when they had the
// right shape, and skipped them otherwise: a script that sent `kind: "Slots"`
// beside a rename got 200, the rename, and no kind. A `layoutRev` that was not
// a number was skipped too, which is the "overwrite anyway" path: the save went
// through over whatever another editor had saved. POST /api/views turned a
// malformed kind or surface into the default the same way. Each is now a 400
// naming the field, and nothing in the body lands.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-view-patch-malformed-");

const patch = (body: Record<string, unknown>) => callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body });
const v1 = () => stageController.getViews().find((v) => v.id === "v1");

const MALFORMED: [field: string, body: Record<string, unknown>][] = [
  ["kind", { kind: "Slots" }],
  ["kind", { kind: null }],
  ["surface", { surface: "wall" }],
  ["ndiSource", { ndiSource: 7 }],
  ["serviceCueLayoutId", { serviceCueLayoutId: 7 }],
  ["scriptViewLayoutId", { scriptViewLayoutId: false }],
  ["hideChrome", { hideChrome: "yes" }],
  ["layoutRev", { layout: { objects: [], canvas: { width: 1920, height: 1080 } }, layoutRev: "3" }],
  ["layoutRev", { layout: { objects: [], canvas: { width: 1920, height: 1080 } }, layoutRev: 2.5 }],
  ["layoutRev", { layout: { objects: [], canvas: { width: 1920, height: 1080 } }, layoutRev: -1 }],
];

describe("PATCH /api/views/:id — a malformed field is a 400 naming it", () => {
  for (const [field, body] of MALFORMED) {
    it(`${field}: ${JSON.stringify(body[field])}`, async () => {
      const before = structuredClone(v1());
      const r = await patch({ name: "Renamed", ...body });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.match((r.json as { error: string }).error, new RegExp(`body\\.${field}\\b`));
      assert.deepEqual(v1(), before, "a refused PATCH changed the view");
    });
  }

  it("a well-formed body still saves", async () => {
    const r = await patch({ name: "Renamed", kind: "custom", hideChrome: true, layout: { objects: [], canvas: { width: 1920, height: 1080 } }, layoutRev: 0 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(v1()?.name, "Renamed");
    assert.equal(v1()?.kind, "custom");
    assert.equal(v1()?.hideChrome, true);
    assert.equal(v1()?.layoutRev, 1);
  });
});

describe("POST /api/views — a malformed kind or surface is a 400, not the default", () => {
  for (const [field, body] of [["kind", { kind: "Slots" }], ["surface", { surface: "wall" }]] as const) {
    it(field, async () => {
      const count = stageController.getViews().length;
      const r = await callRoute(viewRoutes, "/api/views", { method: "POST", body: { name: "New", ...body } });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.match((r.json as { error: string }).error, new RegExp(`body\\.${field}\\b`));
      assert.equal(stageController.getViews().length, count, "a refused create made a view");
    });
  }
});
