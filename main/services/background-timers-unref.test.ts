// A background poll or housekeeping sweep must never be what keeps the process alive.
//
// The update check's hourly interval, the roster and auto-refresh timers, the
// cache prune, and the OBS, OSC, TSL and wireless-meter polls were each held on a
// long-lived object with no unref, while their siblings (the slots prune, the
// calendar refresh, the video polls) had it. A process whose only remaining work
// is one of these has nothing to wait for.
//
// Each site is driven through the real method that arms it, under REAL timers:
// node:test's mock timers report hasRef() === true whatever is done to them, so a
// mocked handle cannot tell an unref'd timer from a held one (the cache prune's
// interval is the exception: reaching it needs the boot delay mocked, and only
// that one handle is real). Each test clears what it armed.
//
// What this file does not hold: one-shot timers that carry pending work (a
// debounced write, a retry, a deadline), which are left holding the process on
// purpose.

import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-timers-unref-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { cacheMaintenance } = await import("./cache-maintenance.js");
const { obsService } = await import("./obs-service.js");
const { oscManager } = await import("./osc-manager.js");
const { tslService } = await import("./tsl-service.js");
const { SennheiserEwDx } = await import("../providers/wireless/sennheiser-ewdx.js");

type Handle = NodeJS.Timeout | null | undefined;

function assertUnref(handle: Handle, what: string): void {
  assert.ok(handle, `${what}: nothing was armed, so this test proves nothing`);
  assert.equal(handle.hasRef(), false, `${what} keeps the process alive`);
}

describe("background timers do not hold the process open", () => {
  it("the hourly update check", () => {
    const ctl = stageController as unknown as { startUpdateChecks(): void; updateCheckTimer: Handle };
    try {
      ctl.startUpdateChecks();
      assertUnref(ctl.updateCheckTimer, "the hourly update check");
    } finally {
      stageController.stopUpdateChecks();
    }
  });

  it("the PCO auto-refresh timer", () => {
    const ctl = stageController as unknown as { autoRefreshTimer: Handle };
    try {
      stageController.startAutoRefresh();
      assertUnref(ctl.autoRefreshTimer, "the PCO auto-refresh");
    } finally {
      stageController.stopAutoRefresh();
    }
  });

  it("the roster refresh timer", () => {
    const ctl = stageController as unknown as { rosterRefreshTimer: Handle };
    try {
      stageController.startAutoRefresh();
      assertUnref(ctl.rosterRefreshTimer, "the roster refresh");
    } finally {
      stageController.stopAutoRefresh();
    }
  });

  it("the cache prune's boot delay", () => {
    const m = cacheMaintenance as unknown as { initialTimer: Handle };
    try {
      cacheMaintenance.start();
      assertUnref(m.initialTimer, "the cache prune's boot delay");
    } finally {
      cacheMaintenance.stop();
    }
  });

  it("the cache prune's daily interval", (t) => {
    const m = cacheMaintenance as unknown as { intervalTimer: Handle };
    t.mock.method(cacheMaintenance, "runOnce", async () => []);
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      cacheMaintenance.start();
      mock.timers.tick(30_000);
      assertUnref(m.intervalTimer, "the cache prune's daily interval");
    } finally {
      cacheMaintenance.stop();
      mock.timers.reset();
    }
  });

  it("the OBS status keepalive", () => {
    const obs = obsService as unknown as { startKeepalive(adapter: object): void; pollTimer: Handle };
    try {
      obs.startKeepalive({});
      assertUnref(obs.pollTimer, "the OBS status keepalive");
    } finally {
      if (obs.pollTimer) clearInterval(obs.pollTimer);
      obs.pollTimer = null;
    }
  });

  it("the OSC hostname re-resolve and a target's subscribe keepalive", (t) => {
    const osc = oscManager as unknown as {
      startResolving(): void;
      startSubscribe(target: object, host: string, port: number): void;
      sendRaw(host: string, port: number, packet: Buffer): Promise<void>;
      resolveTimer: Handle;
      subTimers: Map<string, NodeJS.Timeout>;
    };
    t.mock.method(oscManager, "sendRaw" as never, (async () => {}) as never);
    try {
      osc.startResolving();
      assertUnref(osc.resolveTimer, "the OSC hostname re-resolve");
      osc.startSubscribe({ id: "t1", config: { subscribeAddress: "/subscribe" } }, "127.0.0.1", 9);
      assertUnref(osc.subTimers.get("t1"), "an OSC target's subscribe keepalive");
    } finally {
      oscManager.stop();
    }
  });

  it("the TSL scoreboard refresh", () => {
    const tsl = tslService as unknown as { refreshTimer: Handle };
    try {
      tslService.configure("127.0.0.1", 9, []);
      tslService.start();
      assertUnref(tsl.refreshTimer, "the TSL scoreboard refresh");
    } finally {
      tslService.stop();
    }
  });

  it("a wireless provider's meter poll", async (t) => {
    const p = new SennheiserEwDx();
    const prov = p as unknown as { intervals: Map<string, NodeJS.Timeout>; startTimers(): void; stopAllTimers(): void };
    Object.assign(p, { send: () => {}, onPoll: () => {} });
    recordConsole(t);
    await p.connect({ meterRateMs: 1000 });
    try {
      prov.startTimers();
      assert.ok(prov.intervals.size > 0, "the provider armed no interval, so this test proves nothing");
      for (const [name, handle] of prov.intervals) assertUnref(handle, `the wireless provider's "${name}" poll`);
    } finally {
      prov.stopAllTimers();
    }
  });
});
