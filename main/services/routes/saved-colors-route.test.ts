// POST /api/saved-colors keeps only a colour the picker can read back: a 2 MB
// colour was accepted, and any text at all was kept as a colour. A colour stored
// before the check can still be forgotten.
//
// Driven through the real handler against the real controller and store in a
// temp data dir.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-saved-colors-route-", { home: true });

const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { callRoute } = await import("./route-harness.js");
const { stageController } = await import("../stage-controller.js");
const { savedColorsStore } = await import("../saved-colors-store.js");

(stageController as unknown as { broadcast: () => void }).broadcast = () => {};
await savedColorsStore.init();

const save = (body: unknown) => callRoute(displaySettingsRoutes, "/api/saved-colors", { method: "POST", body });

describe("POST /api/saved-colors", () => {
  const NOT_COLORS: [string, unknown][] = [
    ["a 2 MB colour", `#${"f".repeat(2 * 1024 * 1024)}`],
    // Read by the grammar, so only the length limit refuses it.
    ["a colour the picker reads, past 64 characters", `rgb(${"0".repeat(60)},0,0)`],
    ["text that is no colour", "the blue from last year"],
    ["a named colour the picker cannot read", "red"],
    ["no colour", undefined],
  ];
  for (const [what, color] of NOT_COLORS) {
    it(`keeping ${what} is a 400 and keeps nothing`, async () => {
      const r = await save({ color, keep: true });
      assert.equal(r.status, 400, `answered ${r.status}`);
      assert.match((r.json as { error: string }).error, /color the picker reads/);
      assert.deepEqual(stageController.getState().savedColors, []);
    });
  }

  it("keeps what the picker sends, opaque or translucent", async () => {
    for (const color of ["#2dd496", "rgba(45,212,150,0.1)"]) {
      const r = await save({ color, keep: true });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    }
    assert.deepEqual(stageController.getState().savedColors, ["rgba(45,212,150,0.1)", "#2dd496"]);
  });

  it("forgets a stored colour that is no colour", async () => {
    await savedColorsStore.add("old junk");
    await stageController.setSavedColor("#2dd496", true);
    const r = await save({ color: "old junk", keep: false });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(stageController.getState().savedColors.includes("old junk"), false);
  });
});
