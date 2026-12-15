// "Make a role for each" asks the server to add a role for every category of a service
// type that no role covers. It reads the categories from Planning Center itself, so when
// it adds nothing (not connected, or every category already in a role) the page has
// nothing to show for the click. The /log page has: one [servicecue] line per seed, saying
// what it made or why it made nothing (Planning Center not connected included). A read that
// failed is the route's to answer (servicecue-note-categories-failure.test.ts).
//
// Driven through the real controller and roles store, with Planning Center's answer
// stubbed on the controller.

import assert from "node:assert/strict";
import { afterEach, test, mock } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { setPcoAccount } from "./fixtures/pco-request.js";

tempDataDir("su-seed-log-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoService } = await import("./pco-service.js");
const { serviceCueRolesStore } = await import("./servicecue-roles-store.js");

setPcoAccount(pcoService, "app", "secret");

afterEach(() => mock.restoreAll());

/** Every console.log line `run` writes. */
async function linesOf(run: () => Promise<unknown>): Promise<{ lines: string[]; error: unknown }> {
  let error: unknown = null;
  const lines = await captureConsoleDuringAsync(["log"], async () => {
    try {
      await run();
    } catch (err) {
      error = err;
    }
  });
  return { lines: lines.filter((l) => l.startsWith("[servicecue]")), error };
}

test("a seed that adds roles names them", async () => {
  await serviceCueRolesStore.save([{ id: "r1", name: "Audio", members: ["Audio"] }]);
  const { lines } = await linesOf(() => stageController.seedServiceCueRoles("st1", ["Audio", "Lights", "Stage notes"]));
  assert.deepEqual(lines, ["[servicecue] made 2 role(s) for service type st1: Lights, Stage notes"]);
});

test("a seed that adds nothing says why", async () => {
  const covered = await linesOf(() => stageController.seedServiceCueRoles("st1", ["audio"]));
  assert.deepEqual(covered.lines, ["[servicecue] made no roles for service type st1: all 1 of its categories are in a role"]);

  const none = await linesOf(() => stageController.seedServiceCueRoles("st2", []));
  assert.deepEqual(none.lines, ["[servicecue] made no roles for service type st2: Planning Center listed no categories for it"]);
});

test("a seed with Planning Center not connected says so, and reads nothing", async () => {
  setPcoAccount(pcoService, null, "secret");
  try {
    const { lines } = await linesOf(() => stageController.seedServiceCueRoles("st1", ["Audio"]));
    assert.deepEqual(lines, ["[servicecue] made no roles for service type st1: Planning Center is not connected"]);
  } finally {
    setPcoAccount(pcoService, "app", "secret");
  }
});

test("a seeded role never takes an id another role already has", async () => {
  // "role-lights" was seeded once, then renamed and emptied; Lights comes back to be seeded.
  await serviceCueRolesStore.save([{ id: "role-lights", name: "Stage lighting", members: [] }]);
  const roles = await stageController.seedServiceCueRoles("st1", ["Lights"]);
  assert.deepEqual(roles.map((r) => r.id), ["role-lights", "role-lights-2"]);
});
