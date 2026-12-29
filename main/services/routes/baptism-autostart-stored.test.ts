// A settings.json whose baptismAutoStart has no keyword (a restore used to admit
// `{ enabled: true }`) must not take the setting out of the operator's hands:
// POST /api/baptism-auto-start answered 500 ("reading 'slice'") for on and off alike,
// and every live-item change threw in autoStartAction. Also here, the same area: an
// invalid caption color is a 400 that keeps the channel's saved color, and a saved
// color that is not one is skipped on load.
//
// Through the real init() over files on disk and the real route handler.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

// Recorded for the whole file, above the dynamic imports; only what init() wrote is read.
const wrote = recordConsole();
const TMP = tempDataDir("stage-baptism-autostart-stored-", { home: true });

const { stageController } = await import("../stage-controller.js");
const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { callRoute } = await import("./route-harness.js");
const { autoStartAction } = await import("../baptism-autostart.js");

const ctl = stageController as unknown as { broadcast: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.startUpdateChecks = () => {};

await fs.writeFile(
  path.join(TMP, "settings.json"),
  JSON.stringify({ baptismAutoStart: { enabled: true }, captionChannelColors: { Pastor: "#ffcc00", Band: "red", constructor: "#fff" } }),
);
wrote.lines.length = 0;
await stageController.init();
const lines = wrote.text("log", "warn", "error");

const post = (url: string, body: unknown) => callRoute(displaySettingsRoutes, url, { method: "POST", body });

describe("a stored baptismAutoStart with no keyword", () => {
  it("loads as not configured, with the default keyword", () => {
    assert.deepEqual(stageController.getState().baptismAutoStart, { enabled: false, testimonyKeyword: "baptism stories" });
  });

  it("can be turned on, and off again, through the route", async () => {
    const on = await post("/api/baptism-auto-start", { enabled: true });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    assert.deepEqual(stageController.getState().baptismAutoStart, { enabled: true, testimonyKeyword: "baptism stories" });
    const off = await post("/api/baptism-auto-start", { enabled: false });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(stageController.getState().baptismAutoStart?.enabled, false);
  });

  it("never throws in autoStartAction, whatever half of the rule is stored", () => {
    for (const auto of [{ enabled: true }, { testimonyKeyword: "x" }, { enabled: true, testimonyKeyword: 5 }, {}, "on", 5]) {
      const act = () => autoStartAction({ itemId: "i", itemTitle: "Baptism Stories", phase: "idle", triggers: null, auto: auto as never });
      assert.doesNotThrow(act, JSON.stringify(auto));
      assert.equal(act(), null, `${JSON.stringify(auto)} started the timer`);
    }
  });
});

describe("caption channel colors", () => {
  it("skips a saved color that is not a color, with a line, and keeps the rest", () => {
    assert.deepEqual(stageController.getState().captionChannelColors, { Pastor: "#ffcc00" });
    const said = lines.filter((l) => l.startsWith("[settings]") && l.includes("caption color"));
    assert.equal(said.length, 1, lines.join("\n"));
    assert.match(said[0]!, /2 saved caption color\(s\) .*Band, constructor/);
  });

  it("answers 400 to a color that is not one, and keeps the channel's saved color", async () => {
    for (const color of ["red", "#12", "not a color", 5, true, {}]) {
      const r = await post("/api/caption-colors", { channel: "Pastor", color });
      assert.equal(r.status, 400, `${JSON.stringify(color)} answered ${r.status}`);
      assert.equal(stageController.getState().captionChannelColors.Pastor, "#ffcc00");
    }
  });

  it("still sets a hex color, with or without its #, and clears on null", async () => {
    assert.equal((await post("/api/caption-colors", { channel: "Pastor", color: "00ff00" })).status, 200);
    assert.equal(stageController.getState().captionChannelColors.Pastor, "#00ff00");
    assert.equal((await post("/api/caption-colors", { channel: "Pastor", color: null })).status, 200);
    assert.equal(stageController.getState().captionChannelColors.Pastor, undefined);
  });
});
