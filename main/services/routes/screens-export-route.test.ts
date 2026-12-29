// GET /api/outputs/export and the import's `include`, through the real handler.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { outputRouteHarness } from "../fixtures/output-routes.js";
import { recordConsole } from "../fixtures/console-record.js";
import type { ViewBundle } from "../../types/view-bundle.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-screens-export-");
const { viewsStore } = await import("../views-store.js");

const get = async (query: string) => {
  await viewsStore.save(stageController.getViews());
  return callRoute(viewRoutes, `/api/outputs/export${query}`);
};

describe("GET /api/outputs/export", () => {
  test("a screen and a view answer the file for each kind, under its own name", async () => {
    const screens = await get("?screens=wall");
    assert.equal(screens.status, 200);
    assert.equal((screens.json as ViewBundle).kind, "stage-utility-screens");
    assert.match(screens.headers["content-disposition"]!, /"stage-utility-screens-\d{4}-\d\d-\d\d\.json"$/);
    const views = await get("?views=v1");
    assert.equal((views.json as ViewBundle).kind, "stage-utility-view");
    assert.match(views.headers["content-disposition"]!, /"stage-utility-views-\d{4}-\d\d-\d\d\.json"$/);
  });

  const refusals: [string, number, RegExp][] = [
    ["", 400, /pick at least one/],
    ["?screens=,&views=", 400, /pick at least one/],
    ["?views=home", 400, /Home/],
    ["?screens=wall,nope", 404, /unknown screen nope/],
    ["?screens=wall&views=v1,gone", 404, /unknown view gone/],
  ];
  for (const [query, status, why] of refusals) {
    test(`"${query}" is ${status}, saying why`, async () => {
      const r = await get(query);
      assert.equal(r.status, status);
      assert.match((r.json as { error: string }).error, why);
    });
  }
});

describe("POST /api/views/import's include", () => {
  const view = (id: string) => ({ id, name: id, kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1, height: 1 }, objects: [] } });
  const file = {
    kind: "stage-utility-screens", version: 1, views: [view("a"), view("b")],
    screens: [{ id: "display-1", name: "Lobby", viewId: "a" }, { id: "display-2", name: "Hall", viewId: "b" }],
  };
  const post = (body: unknown) => callRoute(viewRoutes, "/api/views/import", { method: "POST", body });

  test("brings in what it names and nothing else", async (t) => {
    recordConsole(t);
    const r = await post({ bundle: file, include: { screens: ["display-2"], views: [] } });
    assert.equal(r.status, 200, r.body);
    const report = r.json as { screens: { name: string }[]; views: { name: string }[] };
    assert.deepEqual(report.screens.map((s) => s.name), ["Hall"]);
    assert.deepEqual(report.views.map((v) => v.name), ["b"]);
  });

  const refusals: [string, unknown, RegExp][] = [
    ["a list", ["display-1"], /body\.include must be/],
    ["one list missing", { screens: ["display-1"] }, /body\.include must be/],
    ["an id that is a number", { screens: [1], views: [] }, /body\.include must be/],
    ["a screen the file does not hold", { screens: ["display-9"], views: [] }, /screen that is not in the file: display-9/],
    ["a view the file does not hold", { screens: [], views: ["z"] }, /view that is not in the file: z/],
    ["nothing", { screens: [], views: [] }, /nothing in the file was chosen/],
  ];
  for (const [what, include, why] of refusals) {
    test(`${what} is a 400, logged, with nothing written`, async (t) => {
      const said = recordConsole(t);
      const before = await viewsStore.load();
      const r = await post({ bundle: file, include });
      assert.equal(r.status, 400);
      assert.match((r.json as { error: string }).error, why);
      assert.deepEqual(await viewsStore.load(), before);
      assert.equal(said.matching("[view-import] refused:").length, 1);
    });
  }

  test("a feeds switch that is not true or false is a 400", async (t) => {
    recordConsole(t);
    const r = await post({ bundle: file, feeds: "yes" });
    assert.equal(r.status, 400);
    assert.match((r.json as { error: string }).error, /body\.feeds \(boolean\) required/);
  });
});
