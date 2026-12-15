// The view, screen and layout-library routes refuse a body of the wrong shape
// with a 400 that says why, and an unknown target with a 404, and store nothing.
// Each of these once answered 200 having stored what no reader could use, or a
// 500 for the caller's own mistake.
//
// Driven through the real handlers against the real controller and stores in a
// temp data dir. Every id and name is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-view-body-shape-");

/**
 * Every route that takes a list of ids. Sorted, one per line.
 */
const ID_LISTS: [string, string][] = [
  ["POST /api/allowed-service-types", "/api/allowed-service-types"],
  ["POST /api/outputs/reorder", "/api/outputs/reorder"],
  ["POST /api/views/reorder", "/api/views/reorder"],
];

describe("a list of ids holding something other than text", () => {
  for (const [route, path] of ID_LISTS) {
    it(`${route}: is a 400 and stores nothing`, async () => {
      const before = JSON.stringify(stageController.getState());
      const r = await callRoute(viewRoutes, path, { method: "POST", body: { ids: ["v1", 7, { id: "x" }] } });
      assert.equal(r.status, 400, `answered ${r.status}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, /body\.ids must be a list of/);
      assert.equal(JSON.stringify(stageController.getState()), before, "the state changed");
    });
  }

  it("a list of text is still taken by every one of them", async () => {
    for (const [route, path] of ID_LISTS) {
      const r = await callRoute(viewRoutes, path, { method: "POST", body: { ids: ["v1"] } });
      assert.equal(r.status, 200, `${route} answered ${r.status}: ${JSON.stringify(r.json)}`);
    }
  });
});

describe("POST /api/notes", () => {
  const BAD_CONTENT: [string, unknown][] = [
    ["text that is an object", { text: { a: 1 } }],
    ["a checklist row with no done", { items: [{ id: "r1", text: "Mics" }] }],
    ["content that is a list", ["Mics"]],
  ];
  for (const [what, content] of BAD_CONTENT) {
    it(`${what} is a 400 and stores nothing`, async () => {
      const r = await callRoute(viewRoutes, "/api/notes", { method: "POST", body: { objectId: "note-1", content } });
      assert.equal(r.status, 400, `answered ${r.status}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, /body\.content must be/);
      assert.equal(stageController.getState().notesByObject["note-1"], undefined);
    });
  }

  it("text and checklist rows are taken", async () => {
    const content = { text: "Line one\nLine two", items: [{ id: "r1", text: "Mics", done: true }] };
    const r = await callRoute(viewRoutes, "/api/notes", { method: "POST", body: { objectId: "note-2", content } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(stageController.getState().notesByObject["note-2"], content);
  });
});
