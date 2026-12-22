// A view's layoutRev is a number, on restore and on every save.
//
// The restore check passed layoutRev through unread, so a backup holding
// `"layoutRev": "3"` restored it as text. The next layout save counted on it as
// stored, `"3" + 1`, and wrote "31"; an editor that opened revision 3 was
// refused as stale on every save, since 3 is not "3". A restore now fits the
// revision to the number it spells, on one line, never dropping it (an unset
// revision is what marks Home as never edited); an import, through the same
// check, refuses it. A save and a Button bind read a stored revision through
// layoutRevOf, so a views.json that already holds text counts on from its
// number (and loads as one: view-layout-rev-load.test.ts).
//
// createdAt is left as it is: nothing reads it, and an import accepts a number
// there, which a restore must then take back unchanged (view-import.test.ts).

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outputRouteHarness } from "./fixtures/output-routes.js";
import type { View } from "../types/views.js";

const { viewRoutes, callRoute, stageController } = await outputRouteHarness("stage-view-layout-rev-");
const { checkViewFields, restoreViews } = await import("./views-store.js");

const LAYOUT = { objects: [], canvas: { width: 1920, height: 1080 } };

/** What a restore makes of one view, and the lines it says about it. */
function restoreOne(view: Record<string, unknown>): { view: Record<string, unknown>; said: string[] } {
  const said: string[] = [];
  const [out] = restoreViews([view], (what, value, outcome) => said.push(`${what} was ${JSON.stringify(value)}; ${outcome}`), () => {});
  return { view: out as Record<string, unknown>, said };
}

describe("restoring views.json: layoutRev", () => {
  it("fits a revision held as text to its number, on one line", () => {
    const { view, said } = restoreOne({ id: "v-1", name: "Wall", kind: "custom", createdAt: "", layoutRev: "3" });
    assert.equal(view.layoutRev, 3);
    assert.deepEqual(said, [`view "Wall" (v-1)'s layoutRev was "3"; not a whole number of at least 0; restored as 3`]);
  });

  for (const bad of ["abc", -2, 1.5, true]) {
    it(`fits ${JSON.stringify(bad)} to 0 rather than dropping it`, () => {
      const { view, said } = restoreOne({ id: "v-1", name: "Wall", kind: "custom", createdAt: "", layoutRev: bad });
      assert.equal(view.layoutRev, 0);
      assert.equal(said.length, 1);
    });
  }

  it("is a field the check an import shares names as bad, so an import refuses it", () => {
    const bad: string[] = [];
    checkViewFields({ id: "v-1", name: "Wall", kind: "custom", layoutRev: "3" }, (field, _value, problem) => bad.push(`${field} ${problem}`));
    assert.deepEqual(bad, ["layoutRev must be a whole number of at least 0"]);
  });

  it("leaves a whole-number revision, and an unset one, alone and says nothing", () => {
    for (const layoutRev of [0, 7, null, undefined]) {
      const { view, said } = restoreOne({ id: "v-1", name: "Wall", kind: "custom", createdAt: "2026-01-01T00:00:00.000Z", layoutRev });
      assert.equal(view.layoutRev, layoutRev);
      assert.deepEqual(said, []);
    }
  });
});

describe("saving a layout over a revision stored as text", () => {
  const storeRev = (rev: unknown): void => {
    const state = (stageController as unknown as { state: { views: View[] } }).state;
    state.views = state.views.map((v) => (v.id === "v1" ? ({ ...v, layoutRev: rev } as unknown as View) : v));
  };
  const save = (body: Record<string, unknown>) => callRoute(viewRoutes, "/api/views/v1", { method: "PATCH", body: { layout: LAYOUT, ...body } });
  const rev = () => stageController.getViews().find((v) => v.id === "v1")?.layoutRev;

  it("counts on from its number, not by appending to the text", async () => {
    storeRev("3");
    const r = await save({});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(rev(), 4);
  });

  it("an editor that opened that revision is not refused as stale", async () => {
    storeRev("3");
    const r = await save({ layoutRev: 3 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(rev(), 4);
  });
});

describe("binding a Button over a revision stored as text", () => {
  it("counts on from its number, as a layout save does", async () => {
    const button = { id: "b1", x: 0, y: 0, w: 10, h: 10, z: 0, config: { type: "cue-button", cue: "" } };
    const state = (stageController as unknown as { state: { views: View[] } }).state;
    state.views = state.views.map((v) =>
      v.id === "v1" ? ({ ...v, kind: "custom", layout: { ...LAYOUT, objects: [button] }, layoutRev: "3" } as unknown as View) : v,
    );
    assert.equal(await stageController.bindButtonCue({ viewId: "v1", objectId: "b1" }, "house_lights"), 4);
    assert.equal(stageController.getViews().find((v) => v.id === "v1")?.layoutRev, 4);
  });
});
