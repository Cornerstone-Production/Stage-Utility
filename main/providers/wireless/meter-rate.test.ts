// The wireless meter rate is a polling cadence an operator types, saved in
// settings.json and carried by every backup. setInterval holds its delay in a
// signed 32-bit integer and runs anything longer as 1 ms, so a rate of 3e9 ms
// polled every receiver a thousand times a second, for good.
//
// Real path: the manager reading a saved rate at start, and a Sennheiser
// driver's connect() and link timers, under node:test's mock timers, which
// overflow exactly as Node does. The driver is given no address, so it opens
// no socket, and send() is stubbed: nothing reaches a device.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { captureConsole } from "../../services/fixtures/capture-console.js";
import { tempDataDir } from "../../services/fixtures/temp-data-dir.js";

const DATA = tempDataDir("meter-rate-");
const SETTINGS = join(DATA, "settings.json");
writeFileSync(SETTINGS, JSON.stringify({ wirelessMeterRateMs: 3e9 }));

const { SennheiserEwDx } = await import("./sennheiser-ewdx.js");
const { wirelessManager } = await import("../../services/wireless-manager.js");
const { settingsStore } = await import("../../services/settings-store.js");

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

  it("a saved rate that is not a number runs at 1000 ms and says it is not a number", async (t) => {
    await settingsStore.patch({ wirelessMeterRateMs: null as unknown as number });
    const lines = captureConsole(t, "log", "warn");
    await wirelessManager.init();
    assert.equal(wirelessManager.getMeterRate(), 1000);
    assert.deepEqual(
      lines.filter((l) => l.includes("saved meter rate")),
      ["[wireless] the saved meter rate null is not a number; using 1000 ms"],
    );
  });
});

describe("a Sennheiser driver handed a meter rate Node cannot hold", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval"] }));
  afterEach(() => mock.timers.reset());

  it("polls at the subscription's renewal cadence, not every millisecond", async (t) => {
    captureConsole(t, "log", "warn", "error");
    const p = new SennheiserEwDx();
    let polls = 0;
    Object.assign(p, { send: () => {}, onPoll: () => (polls += 1) });
    await p.connect({ meterRateMs: 3e9 });
    (p as unknown as { startTimers: () => void }).startTimers();
    assert.equal(polls, 1, "the first poll goes out at once");
    for (let i = 0; i < 1000; i++) mock.timers.tick(1);
    assert.equal(polls, 1, `polled ${polls - 1} more times in one second`);
    // An EW-DX subscription lives 15 s, so its poll never waits for the 60 s
    // ceiling: it renews every 10 s (see sennheiser-renew-and-wake.test.ts).
    mock.timers.tick(9_000);
    assert.equal(polls, 2, "the poll stopped altogether");
    await p.disconnect();
  });
});
