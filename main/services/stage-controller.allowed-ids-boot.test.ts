// A stored list of allowed service types holding something a restore drops (an
// entry that is not text, an id past the route's 64 characters):
// the boot check names it on [settings] and leaves the file as it is
// (config-snapshot checkOnDisk), and the controller reads the list without it,
// as a restore would keep it (restore-check's boundedNames). Before, a
// hand-edited 7 was held in state and broadcast to every page.
//
// The file is written before the controller is imported, so its first read is
// cold, as it is at boot, and the check runs before init, as server.ts runs it.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-allowed-ids-boot-", { home: true });
const STORED = ["1501", 7, { id: "x" }, "9".repeat(65), "1502"];
await fs.writeFile(path.join(TMP, "settings.json"), JSON.stringify({ outputs: [], allowedServiceTypeIds: STORED }));
await fs.writeFile(path.join(TMP, "views.json"), "[]");

const { configSnapshot } = await import("./config-snapshot.js");
const { stageController } = await import("./stage-controller.js");

// Nothing in this file reads Planning Center; a background plan re-selection this
// file sets off gets an empty answer from the transport, never the network.
const { pcoHttp } = await import("./pco-http.js");
const { jsonApi, restorePcoRequest, stubPcoRequest } = await import("./fixtures/pco-request.js");
stubPcoRequest(pcoHttp, () => jsonApi([]));
after(() => restorePcoRequest(pcoHttp));
const ctl = stageController as unknown as { broadcast: () => void; recomputeResolved: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.recomputeResolved = () => {};
ctl.startUpdateChecks = () => {};

after(() => {
  stageController.pauseBackgroundWork();
});

const storedIds = async (): Promise<unknown> => JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")).allowedServiceTypeIds;

test("boot names the entries a restore would drop, holds only the rest, and leaves the file as it is", async (t) => {
  const heard = recordConsole(t);
  await configSnapshot.checkOnDisk();
  const lines = heard.text("warn");
  const said = lines.filter((l) => l.startsWith("[settings] stored allowedServiceTypeIds"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.match(said[0]!, /2 not text, 1 not one line of at most 64 characters dropped/);
  // Worded as what a restore would do: the check changes nothing on disk.
  for (const line of said) assert.match(line, /; a restore would take it as: .*\. Left on disk as it is until that is next saved$/);

  await stageController.init();
  assert.deepEqual(stageController.getState().allowedServiceTypeIds, ["1501", "1502"], "an entry that is not text was held in state");
  assert.deepEqual(await storedIds(), STORED, "the boot rewrote the operator's file");
});

test("the next save of the allowlist writes it without them", async () => {
  await stageController.setAllowedServiceTypes(stageController.getState().allowedServiceTypeIds);
  assert.deepEqual(await storedIds(), ["1501", "1502"]);
});
