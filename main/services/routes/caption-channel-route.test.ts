// POST /api/caption-colors names a channel. A missing, unsafe or multi-line one used to
// answer 200 having saved nothing, so the picker read as set; now it is a 400. A channel
// already saved past a rule added since can still be cleared.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, it } from "node:test";
import { captureConsoleDuringAsync } from "../fixtures/capture-console.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-caption-channel-", { home: true });
const LONG = "L".repeat(80);

const { stageController } = await import("../stage-controller.js");
const { displaySettingsRoutes } = await import("./display-settings-routes.js");
const { callRoute } = await import("./route-harness.js");
const { settingsRestoreCheck } = await import("../settings-restore-check.js");

const ctl = stageController as unknown as { broadcast: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.startUpdateChecks = () => {};

await fs.writeFile(path.join(TMP, "settings.json"), JSON.stringify({ captionChannelColors: { [LONG]: "#ffcc00" } }));
await captureConsoleDuringAsync(["log", "warn", "error"], () => stageController.init());

const post = (body: unknown) => callRoute(displaySettingsRoutes, "/api/caption-colors", { method: "POST", body });
const colors = () => stageController.getState().captionChannelColors;

describe("the channel of a caption color pick", () => {
  it("is refused with 400 when it is missing, blank, unsafe, over one line or over 64 characters", async () => {
    const before = JSON.stringify(colors());
    for (const channel of [undefined, "", "   ", "__proto__", "a\nb", "Pastor\u202e", "x".repeat(65), 5]) {
      const out = await post({ channel, color: "#00ff00" });
      assert.equal(out.status, 400, `channel ${JSON.stringify(channel)} answered ${out.status}`);
      assert.match(out.body, /body\.channel must be a channel name/);
    }
    assert.equal(JSON.stringify(colors()), before, "a refused pick changed the colors");
  });

  it("takes a name, trimmed, and sets then clears it", async () => {
    assert.equal((await post({ channel: " Pastor ", color: "00ff00" })).status, 200);
    assert.equal(colors().Pastor, "#00ff00");
    assert.equal((await post({ channel: "Pastor", color: null })).status, 200);
    assert.equal(colors().Pastor, undefined);
  });

  it("can clear one saved before the cap, and still refuses a new pick that long", async () => {
    assert.equal((await post({ channel: LONG, color: "#123456" })).status, 200, "recolouring a channel saved before the cap was refused");
    assert.equal(colors()[LONG], "#123456");
    assert.equal((await post({ channel: LONG, color: null })).status, 200);
    assert.equal(colors()[LONG], undefined);
    assert.equal((await post({ channel: LONG, color: "#123456" })).status, 400);
  });
});

describe("a restored caption color", () => {
  it("is dropped and said, not a reason to refuse the backup", async () => {
    let result: Awaited<ReturnType<typeof settingsRestoreCheck>> | undefined;
    const lines = await captureConsoleDuringAsync(["warn"], async () => {
      result = await settingsRestoreCheck({ captionChannelColors: { Pastor: "#ffcc00", Band: "red; nonsense", __proto__x: "#fff", constructor: "#fff" } });
    });
    assert.ok(result?.ok, `refused: ${result && !result.ok ? result.reason : ""}`);
    const value = (result as { ok: true; value: { captionChannelColors: Record<string, string> } }).value;
    assert.deepEqual(value.captionChannelColors, { Pastor: "#ffcc00", __proto__x: "#fff" });
    assert.equal(lines.filter((l) => l.startsWith("[config-snapshot] restore:")).length, 2, JSON.stringify(lines));
  });
});
