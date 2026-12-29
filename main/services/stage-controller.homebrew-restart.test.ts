// Where an update restarts the server itself (Homebrew), the restart cannot be held.
//
// brew stops the service and swaps the keg before the app could hold anything, so
// "Install, restart when I say" (the auto-install mode) is not honoured there:
//   - the write that asks for it is refused, in words;
//   - a stored auto-install reads as auto-full, with its day and hour, and the file
//     is left as the operator saved it;
//   - that is said once on [updater];
//   - no update is ever asked to defer its restart.
// The kind is declared before the updater loads, as the Homebrew launcher does. Nothing
// here runs brew: the apply is refused before a script is spawned.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-homebrew-restart-", { home: true });
process.env.STAGE_UTILITY_INSTALL_KIND = "homebrew";
const SAVED = { mode: "auto-install", dayOfWeek: 2, hour: 4 };
await fs.writeFile(path.join(TMP, "settings.json"), JSON.stringify({ outputs: [], autoUpdate: SAVED }));
await fs.writeFile(path.join(TMP, "views.json"), "[]");

const { stageController } = await import("./stage-controller.js");
const { updater, CANNOT_DEFER_RESTART } = await import("./updater.js");
const { Refused } = await import("./refused.js");

const { pcoHttp } = await import("./pco-http.js");
const { jsonApi, restorePcoRequest, stubPcoRequest } = await import("./fixtures/pco-request.js");
stubPcoRequest(pcoHttp, () => jsonApi([]));
after(() => restorePcoRequest(pcoHttp));
const ctl = stageController as unknown as { broadcast: () => void; recomputeResolved: () => void; startUpdateChecks: () => void };
ctl.broadcast = () => {};
ctl.recomputeResolved = () => {};
ctl.startUpdateChecks = () => {};
after(() => stageController.pauseBackgroundWork());

const storedMode = async (): Promise<unknown> => JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")).autoUpdate.mode;

test("a stored auto-install runs as auto-full with its schedule, is said once, and the file is untouched", async (t) => {
  const said = recordConsole(t);
  await stageController.init();
  const { autoUpdate } = stageController.getState();
  assert.deepEqual(autoUpdate, { mode: "auto-full", dayOfWeek: 2, hour: 4 });
  const lines = said.text("log");
  const waiting = lines.filter((l) => l.startsWith("[updater] the saved update mode waits for a restart"));
  assert.equal(waiting.length, 1, lines.join("\n"));
  assert.equal(await storedMode(), "auto-install", "the operator's file was rewritten");
});

test("the write that asks for the held restart is refused with the reason, and nothing changes", async () => {
  await assert.rejects(stageController.setAutoUpdate({ mode: "auto-install" }), (err: unknown) => {
    assert.ok(err instanceof Refused, String(err));
    assert.equal(err.message, CANNOT_DEFER_RESTART);
    return true;
  });
  assert.equal(stageController.getState().autoUpdate.mode, "auto-full");
});

test("the other writes still work, and the status says the restart cannot be held", async () => {
  await stageController.setAutoUpdate({ hour: 5 });
  await stageController.setAutoUpdate({ mode: "manual" });
  assert.deepEqual(stageController.getState().autoUpdate, { mode: "manual", dayOfWeek: 2, hour: 5 });
  assert.equal(updater.getStatus().canDeferRestart, false);
  assert.equal(updater.getStatus().restartPending, false);
});
