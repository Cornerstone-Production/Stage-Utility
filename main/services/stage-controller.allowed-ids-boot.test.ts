// A stored list of allowed service types holding something other than text:
// the boot check names it on [settings] and leaves the file as it is
// (config-snapshot checkOnDisk), and the controller reads the list without it,
// as a restore would keep it (settings-restore-check's `texts`). Before, a
// hand-edited 7 was held in state and broadcast to every page.
//
// The file is written before the controller is imported, so its first read is
// cold, as it is at boot, and the check runs before init, as server.ts runs it.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, test } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-allowed-ids-boot-", { home: true });
const STORED = ["1501", 7, { id: "x" }, "1502"];
await fs.writeFile(path.join(TMP, "settings.json"), JSON.stringify({ outputs: [], allowedServiceTypeIds: STORED }));
await fs.writeFile(path.join(TMP, "views.json"), "[]");

const { configSnapshot } = await import("./config-snapshot.js");
const { stageController } = await import("./stage-controller.js");
const ctl = stageController as unknown as { broadcast: () => void; recomputeResolved: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.recomputeResolved = () => {};
ctl.startUpdateChecks = () => {};

after(() => {
  stageController.pauseBackgroundWork();
});

const storedIds = async (): Promise<unknown> => JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")).allowedServiceTypeIds;

test("boot names the entries that are not text, holds only the text ones, and leaves the file as it is", async (t) => {
  const lines = captureConsole(t, "warn");
  await configSnapshot.checkOnDisk();
  const said = lines.filter((l) => l.startsWith("[settings] stored allowedServiceTypeIds"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.match(said[0]!, /2 entry or entries that are not text dropped/);

  await stageController.init();
  assert.deepEqual(stageController.getState().allowedServiceTypeIds, ["1501", "1502"], "an entry that is not text was held in state");
  assert.deepEqual(await storedIds(), STORED, "the boot rewrote the operator's file");
});

test("the next save of the allowlist writes it without them", async () => {
  await stageController.setAllowedServiceTypes(stageController.getState().allowedServiceTypeIds);
  assert.deepEqual(await storedIds(), ["1501", "1502"]);
});
