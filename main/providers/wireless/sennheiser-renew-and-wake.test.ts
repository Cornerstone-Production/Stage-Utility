// Two timing faults in the wireless drivers, both invisible to a unit test that
// does not move the clock.
//
// 1. An EW-DX subscription lives 15 s and was renewed every meter rate, which an
//    operator can set up to 60 s: at 20 s or more the receiver stopped telemetry
//    between renewals and the panel went quiet.
// 2. A retry queued while nobody was watching keeps the delay the dormant
//    schedule gave it, up to an hour, even after an operator opens the wireless
//    panel and wants the active cadence.
//
// Real drivers and the real service-window clamp under node:test's mock timers
// (Date included, so elapsed time is measured the way the driver measures it).
// The EW-DX driver is given no address, so it opens no socket, and send() is
// stubbed: nothing reaches a device.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { captureConsole } from "../../services/fixtures/capture-console.js";
import { tempDataDir } from "../../services/fixtures/temp-data-dir.js";

tempDataDir("sennheiser-renew-");

const { SennheiserEwDx } = await import("./sennheiser-ewdx.js");
const { DeviceProviderBase } = await import("./device-provider-base.js");
const { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } = await import("../../services/service-window.js");
const { setSubscriberCheck, subscriptionsChanged } = await import("../../services/broadcaster.js");

const LIFETIME_MS = 15_000;
const MIN = 60_000;

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] }));
afterEach(() => {
  mock.timers.reset();
  setSubscriberCheck(() => true);
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows([]);
});

/** When, in ms from the start, each subscribe went out over `seconds` seconds. */
async function renewals(meterRateMs: number, seconds: number): Promise<number[]> {
  const p = new SennheiserEwDx();
  const at: number[] = [];
  let elapsed = 0;
  Object.assign(p, {
    send: (msg: { osc?: { state?: { subscribe?: unknown } } }) => {
      if (msg.osc?.state?.subscribe) at.push(elapsed);
    },
  });
  await p.connect({ meterRateMs });
  (p as unknown as { onConnected: () => void }).onConnected();
  (p as unknown as { startTimers: () => void }).startTimers();
  for (let s = 0; s < seconds; s++) {
    elapsed += 1000;
    mock.timers.tick(1000);
  }
  await p.disconnect();
  return at;
}

describe("an EW-DX subscription outlives the meter rate", () => {
  for (const meterRateMs of [20_000, 30_000, 60_000]) {
    it(`is renewed inside its ${LIFETIME_MS / 1000} s lifetime at a meter rate of ${meterRateMs / 1000} s`, async (t) => {
      captureConsole(t, "log", "warn");
      const at = await renewals(meterRateMs, 125);
      const gaps = at.slice(1).map((v, i) => v - at[i]);
      assert.ok(at.length > 10, `only ${at.length} subscribes in 125 s: ${at.join(", ")}`);
      assert.ok(
        gaps.every((g) => g < LIFETIME_MS),
        `the receiver was left without a live subscription: gaps of ${gaps.join(", ")} ms against a ${LIFETIME_MS} ms lifetime`,
      );
    });
  }

  it("still renews at the meter rate when that is the shorter", async (t) => {
    captureConsole(t, "log", "warn");
    const at = await renewals(3_000, 12);
    // Twice at 0: the connect-time subscribe and the first poll.
    assert.deepEqual(at, [0, 0, 3000, 6000, 9000, 12000], "a 3 s meter rate no longer renews every 3 s");
  });
});

/** A driver that does nothing but queue a retry. */
class Probe extends DeviceProviderBase {
  protected logTag(): string {
    return "[probe]";
  }
  queue(rawMs: number, fn: () => void): void {
    this.queueReconnect(rawMs, fn);
  }
  stop(): void {
    this.stopAllTimers();
  }
}

/** Dormant: the next service window is a day off, so a retry may wait the idle ceiling. */
function goDormant(): void {
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  serviceWindow.setWindows([{ open: Date.now() + 24 * 60 * MIN, close: Date.now() + 25 * 60 * MIN }]);
  setSubscriberCheck(() => false);
}

describe("a retry queued while nobody is watching", () => {
  it("is pulled to the active cadence when somebody opens the panel", (t) => {
    const lines = captureConsole(t, "log", "warn");
    goDormant();
    const p = new Probe();
    let ran = 0;
    p.queue(60 * MIN, () => (ran += 1));

    mock.timers.tick(10 * MIN);
    assert.equal(ran, 0, "the retry ran before the dormant delay, with nobody watching");

    setSubscriberCheck(() => true);
    subscriptionsChanged();
    mock.timers.tick(1);
    assert.equal(ran, 1, "a subscriber arrived and the retry still waited out its dormant delay");
    assert.deepEqual(
      lines.filter((l) => l.startsWith("[probe]")),
      ["[probe] a retry queued for later is now due in 0s: the wireless panel is open"],
    );
    p.stop();
  });

  it("keeps the part of the active delay it has not yet waited", () => {
    goDormant();
    const p = new Probe();
    let ran = 0;
    p.queue(60 * MIN, () => (ran += 1));
    mock.timers.tick(30_000);
    setSubscriberCheck(() => true);
    subscriptionsChanged();
    mock.timers.tick(89_000);
    assert.equal(ran, 0, "the retry ran before the active 2 minute cap");
    mock.timers.tick(1_001);
    assert.equal(ran, 1, "the retry did not run at the active 2 minute cap");
    p.stop();
  });

  it("is never pushed out when the panel closes again", () => {
    setSubscriberCheck(() => true);
    serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
    serviceWindow.setWindows([{ open: Date.now() + 24 * 60 * MIN, close: Date.now() + 25 * 60 * MIN }]);
    const p = new Probe();
    let ran = 0;
    p.queue(60 * MIN, () => (ran += 1));
    setSubscriberCheck(() => false);
    subscriptionsChanged();
    mock.timers.tick(2 * MIN + 1);
    assert.equal(ran, 1, "the last subscriber leaving moved a queued retry later");
    p.stop();
  });

  it("does not run once the driver has stopped", () => {
    goDormant();
    const p = new Probe();
    let ran = 0;
    p.queue(60 * MIN, () => (ran += 1));
    p.stop();
    setSubscriberCheck(() => true);
    subscriptionsChanged();
    mock.timers.tick(60 * MIN);
    assert.equal(ran, 0, "a stopped driver reconnected when a subscriber arrived");
  });
});
