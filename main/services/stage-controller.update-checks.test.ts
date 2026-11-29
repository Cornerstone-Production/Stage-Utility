// The update check's timers belong to whatever stops them.
//
// A config restore pauses the controller's background work before it lays the
// snapshot down (pauseBackgroundWork). The hourly update check's interval was
// held and cleared, but the one-shot check three seconds after start was not:
// a restore that paused within those three seconds still ran updateCheckTick,
// which can reach updater.applyUpdate in the middle of the restore.
//
// Driven through the real controller with Node's mock timers; the updater is
// stubbed, since checking for an update is the network.

import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "stage-update-checks-"));
process.env.STAGE_UTILITY_DATA = TMP;
process.env.HOME = path.join(TMP, "home");

const { stageController } = await import("./stage-controller.js");
const { updater } = await import("./updater.js");

const ctl = stageController as unknown as { startUpdateChecks: () => void };

afterEach(() => {
  stageController.stopUpdateChecks();
  mock.timers.reset();
  mock.restoreAll();
});

describe("the update check's timers", () => {
  it("runs the first check three seconds after start, while nothing has stopped it", () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const checks = mock.method(updater, "checkForUpdate", async () => ({ behind: 0 }));
    ctl.startUpdateChecks();
    mock.timers.tick(3_000);
    assert.equal(checks.mock.callCount(), 1, "the boot check did not run, so the test below proves nothing");
  });

  it("runs no boot check once background work is paused", () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const checks = mock.method(updater, "checkForUpdate", async () => ({ behind: 0 }));
    ctl.startUpdateChecks();
    stageController.pauseBackgroundWork();
    mock.timers.tick(3_000);
    mock.timers.tick(60 * 60 * 1000);
    assert.equal(
      checks.mock.callCount(),
      0,
      "a restore that paused background work within three seconds of start still had the update check run, and it can apply an update mid-restore",
    );
  });

  it("starting again replaces the boot check rather than adding a second", () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const checks = mock.method(updater, "checkForUpdate", async () => ({ behind: 0 }));
    ctl.startUpdateChecks();
    ctl.startUpdateChecks();
    mock.timers.tick(3_000);
    assert.equal(checks.mock.callCount(), 1, "a restart of the checks left the first boot check armed beside the second");
  });
});
