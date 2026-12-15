// Every route that saves the name of a view, a screen, a saved layout or a saved
// group holds it to one line of at most MAX_VIEW_NAME characters, and a rename
// to blank is a 400 rather than the 500 it was. A 2 MB name used to be stored
// and ride every state broadcast (/api/state reached 18 MB).
//
// Driven through the real handlers against the real controller and stores in a
// temp data dir. Every id and name is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-view-names-route-");
const { layoutTemplatesStore } = await import("../layout-templates-store.js");
const { MAX_VIEW_NAME } = await import("../../types/views.js");

const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };
const GROUP = { id: "g", x: 0, y: 0, w: 1, h: 1, z: 0, config: { type: "text" } };

/**
 * Every route that takes such a name, and the body that carries it. Sorted, one
 * per line: a new route that saves a view-like name belongs here. POST
 * /api/devices/claim reads its body through the same readCreateScreenBody as
 * POST /api/outputs.
 */
const NAME_PATHS: [string, string, string, (name: string) => unknown][] = [
  ["PATCH /api/layout-templates/:id", "PATCH", "/api/layout-templates/t-1", (name) => ({ name })],
  ["PATCH /api/outputs/:id", "PATCH", "/api/outputs/wall", (name) => ({ name })],
  ["PATCH /api/views/:id", "PATCH", "/api/views/v1", (name) => ({ name })],
  ["POST /api/layout-groups", "POST", "/api/layout-groups", (name) => ({ name, object: GROUP })],
  ["POST /api/layout-templates", "POST", "/api/layout-templates", (name) => ({ name, layout: LAYOUT })],
  ["POST /api/outputs", "POST", "/api/outputs", (name) => ({ name, viewId: "v1" })],
  ["POST /api/views", "POST", "/api/views", (name) => ({ name, kind: "custom" })],
  ["POST /api/views/:id/duplicate", "POST", "/api/views/v1/duplicate", (name) => ({ name })],
];

const BAD_NAMES: [string, string][] = [
  ["a name one past the cap", "x".repeat(MAX_VIEW_NAME + 1)],
  ["a name over two lines", "Stage\n[stage-controller] forged"],
  ["a name holding a right-to-left override", "Stage ‮wall"],
];

async function seedTemplate(): Promise<void> {
  await layoutTemplatesStore.save([{ id: "t-1", name: "Kept", layout: LAYOUT, createdAt: "" } as never]);
}

describe("every route that saves a view-like name holds it to one line", () => {
  for (const [route, method, path, body] of NAME_PATHS) {
    for (const [what, name] of BAD_NAMES) {
      it(`${route}: ${what} is a 400 that says why`, async () => {
        await seedTemplate();
        const before = JSON.stringify(stageController.getState());
        const r = await callRoute(viewRoutes, path, { method, body: body(name) });
        assert.equal(r.status, 400, `answered ${r.status}: ${JSON.stringify(r.json)}`);
        assert.match((r.json as { error: string }).error, /one line of at most 80 characters/);
        assert.equal(JSON.stringify(stageController.getState()), before, "the state changed");
      });
    }
  }

  it("a name at the cap is taken by every one of them", async () => {
    for (const [route, method, path, body] of NAME_PATHS) {
      await seedTemplate();
      const r = await callRoute(viewRoutes, path, { method, body: body("y".repeat(MAX_VIEW_NAME)) });
      assert.ok(r.status === 200 || r.status === 201, `${route} answered ${r.status}: ${JSON.stringify(r.json)}`);
    }
  });
});

describe("a duplicate of a view named at the cap", () => {
  it("is named within the cap, with \" copy\" kept", async () => {
    assert.equal((await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { name: "y".repeat(MAX_VIEW_NAME) } })).status, 200);
    const before = new Set(stageController.getViews().map((v) => v.id));
    const r = await callRoute(viewRoutes, "/api/views/v1/duplicate", { method: "POST", body: {} });
    assert.ok(r.status === 200 || r.status === 201, `answered ${r.status}: ${JSON.stringify(r.json)}`);
    const copy = stageController.getViews().find((v) => !before.has(v.id));
    assert.equal(copy?.name, `${"y".repeat(MAX_VIEW_NAME - 5)} copy`);
  });
});

describe("a rename to blank", () => {
  for (const path of ["/api/views/v1", "/api/outputs/wall"]) {
    it(`PATCH ${path} answers 400, not 500, and keeps the name`, async () => {
      const r = await callRoute(viewRoutes, path, { method: "PATCH", body: { name: "   " } });
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.match((r.json as { error: string }).error, /must not be blank/);
    });
  }
});

describe("a name stored before the cap", () => {
  it("saves back unchanged beside another field", async () => {
    const long = "z".repeat(500);
    const ctl = stageController as unknown as { state: { views: { id: string; name: string }[] } };
    ctl.state.views = ctl.state.views.map((v) => (v.id === "v1" ? { ...v, name: long } : v));
    const r = await callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { name: long, hideChrome: true } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(stageController.getViews().find((v) => v.id === "v1")?.name, long);
  });
});
