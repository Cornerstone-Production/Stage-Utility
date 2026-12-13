// The wireless meter rate is a polling cadence an operator types, saved in
// settings.json and carried by every backup. setInterval holds its delay in a
// signed 32-bit integer and runs anything longer as 1 ms, so a rate of 3e9 ms
// polled every receiver a thousand times a second, for good.
//
// Real path: the manager reading a saved rate at start, over a data dir that
// holds nothing else, so no connection dials a device.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { captureConsole } from "../../services/fixtures/capture-console.js";
import { tempDataDir } from "../../services/fixtures/temp-data-dir.js";

const DATA = tempDataDir("meter-rate-");
const SETTINGS = join(DATA, "settings.json");
writeFileSync(SETTINGS, JSON.stringify({ wirelessMeterRateMs: 3e9 }));

const { wirelessManager } = await import("../../services/wireless-manager.js");

describe("a meter rate saved past the ceiling", () => {
  it("runs at the ceiling, says so once, and leaves the saved value alone", async (t) => {
    const lines = captureConsole(t, "log", "warn");
    await wirelessManager.init();
    assert.equal(wirelessManager.getMeterRate(), 60_000);
    assert.deepEqual(
      lines.filter((l) => l.includes("saved meter rate")),
      ["[wireless] the saved meter rate of 3000000000 ms is outside 100..60000 ms; running at 60000 ms until it is set again"],
    );
    assert.equal(JSON.parse(readFileSync(SETTINGS, "utf8")).wirelessMeterRateMs, 3e9, "the operator's saved value was rewritten");
  });
});
