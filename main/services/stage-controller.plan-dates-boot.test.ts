// A settings.json that names no plan restores no plan's dates.
//
// Switching the service type used to clear the plan and leave its dates, in
// memory and on disk. An install that did that has `planId: null` beside the old
// plan's `planDates`, and boot restored them: Home said "No plan selected" over
// the dates of a plan nobody had selected. The dates are read only beside a plan.
//
// The file is written before the controller is imported, so its first read is
// cold, as it is at boot.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-plan-dates-boot-", { home: true });
await fs.writeFile(
  path.join(TMP, "settings.json"),
  JSON.stringify({ outputs: [], serviceTypeId: "2", serviceTypeName: "Wednesday", planId: null, planTitle: null, planDates: "Nov 16" }),
);
await fs.writeFile(path.join(TMP, "views.json"), "[]");

const { stageController } = await import("./stage-controller.js");
const ctl = stageController as unknown as { broadcast: () => void; recomputeResolved: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.recomputeResolved = () => {};
ctl.startUpdateChecks = () => {};

after(() => {
  stageController.pauseBackgroundWork();
});

test("boot restores no plan's dates beside no plan", async () => {
  await stageController.init();
  const s = stageController.getState();
  assert.equal(s.planId, null);
  assert.equal(s.planDates, null, "boot restored an old plan's dates beside no plan, for Home to show under \"No plan selected\"");
});
