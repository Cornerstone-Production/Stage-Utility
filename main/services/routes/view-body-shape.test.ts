// The view, screen and layout-library routes refuse a body of the wrong shape
// with a 400 that says why, and an unknown target with a 404, and store nothing.
// Each of these once answered 200 having stored what no reader could use, or a
// 500 for the caller's own mistake.
//
// Driven through the real handlers against the real controller and stores in a
// temp data dir. Every id and name is invented.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-view-body-shape-");
const { layoutTemplatesStore } = await import("../layout-templates-store.js");
const { layoutGroupsStore } = await import("../layout-groups-store.js");
const { replyStatus } = await import("../reply-error.js");

// Nothing in this file reads Planning Center; a background plan re-selection this
// file sets off gets an empty answer from the transport, never the network.
const { pcoHttp } = await import("../pco-http.js");
const { jsonApi, restorePcoRequest, stubPcoRequest } = await import("../fixtures/pco-request.js");
stubPcoRequest(pcoHttp, () => jsonApi([]));
after(() => restorePcoRequest(pcoHttp));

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

describe("the saved layout and group libraries", () => {
  const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };

  /** Every call that names a saved layout or group by id. Sorted, one per line. */
  const UNKNOWN_TARGETS: [string, string, unknown][] = [
    ["DELETE", "/api/layout-groups/g-gone", undefined],
    ["DELETE", "/api/layout-templates/t-gone", undefined],
    ["PATCH", "/api/layout-templates/t-gone", { name: "Renamed" }],
  ];
  for (const [method, path, body] of UNKNOWN_TARGETS) {
    it(`${method} ${path} for one that is not there is a 404 that names it`, async () => {
      await layoutTemplatesStore.save([{ id: "t-1", name: "Kept", layout: LAYOUT, createdAt: "" } as never]);
      await layoutGroupsStore.save([]);
      let status: number | null;
      let said = "";
      try {
        status = (await callRoute(viewRoutes, path, { method, ...(body ? { body } : {}) })).status;
      } catch (err) {
        // The dispatcher answers a throw with replyStatus.
        status = replyStatus(err);
        said = String(err);
      }
      assert.equal(status, 404, `answered ${status}`);
      assert.match(said, /no saved (layout|group) [tg]-gone/);
      assert.equal((await layoutTemplatesStore.load()).length, 1, "a saved layout was touched");
    });
  }

  const BAD_OBJECTS: [string, unknown][] = [
    ["an empty object", {}],
    ["an object whose config is null", { id: "g", config: null }],
    ["a child with no config", { id: "g", config: { type: "container" }, children: [{ id: "c" }] }],
  ];
  for (const [what, object] of BAD_OBJECTS) {
    it(`POST /api/layout-groups: ${what} is a 400 and saves nothing`, async () => {
      await layoutGroupsStore.save([]);
      const r = await callRoute(viewRoutes, "/api/layout-groups", { method: "POST", body: { name: "Header", object } });
      assert.equal(r.status, 400, `answered ${r.status}: ${JSON.stringify(r.json)}`);
      assert.match((r.json as { error: string }).error, /body\.object must be a layout object/);
      assert.deepEqual(await layoutGroupsStore.load(), []);
    });
  }
});
