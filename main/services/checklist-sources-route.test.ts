// Which plan notes feed the pre-service checklist, and the ways a request can
// eat the operator's choices.
//
// DRIVEN THROUGH THE ROUTE, the way bar-config-store.test.ts is driven, and for
// the same reason: the bug only exists in the route's own coercion of a body it
// was handed. Calling setChecklistSources with a hand-built pair cannot see it.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// Set before the module graph loads, so the stores this route file reaches read
// an empty tree instead of the operator's real config.
const DIR = tempDataDir("checklist-sources-");

const { systemRoutes } = await import("./routes/system-routes.js");
const { callRoute } = await import("./routes/route-harness.js");
const { MAX_CHECKLIST_NAMES, MAX_CHECKLIST_NAME_LENGTH } = await import("./settings-rules.js");

const save = (body: unknown) =>
  callRoute(systemRoutes, "/api/checklist-sources", { method: "POST", body: body as never });

/** What actually reached the disk — the cache reads as saved either way. */
const onDisk = () => {
  const raw = JSON.parse(fs.readFileSync(path.join(DIR, "settings.json"), "utf8")) as {
    checklistNoteCategories?: string[];
    checklistNoteTeams?: string[];
  };
  return { categories: raw.checklistNoteCategories ?? [], teams: raw.checklistNoteTeams ?? [] };
};

describe("POST /api/checklist-sources", () => {
  test("both lists save", async () => {
    const out = await save({ categories: ["Audio Notes"], teams: ["Front of House"] });
    assert.equal(out.status, 200);
    assert.deepEqual(onDisk(), { categories: ["Audio Notes"], teams: ["Front of House"] });
  });

  test("THE GUARD: saving only the categories leaves the teams alone", async () => {
    // THE BUG. `list(v)` returned [] for anything that was not an array, and
    // the route passed both lists positionally — so a body naming only one
    // list handed the setter [] for the other and deleted it, with a 200.
    await save({ categories: ["Audio Notes", "Video Notes"] });

    assert.deepEqual(onDisk().teams, ["Front of House"], "saving the categories wiped the teams");
    assert.deepEqual(onDisk().categories, ["Audio Notes", "Video Notes"]);
  });

  test("THE GUARD, mirrored: saving only the teams leaves the categories alone", async () => {
    // Not symmetric by construction — each list is resolved on its own line —
    // so each direction is its own guard.
    await save({ teams: ["Front of House", "Broadcast"] });

    assert.deepEqual(
      onDisk().categories,
      ["Audio Notes", "Video Notes"],
      "saving the teams wiped the categories",
    );
    assert.deepEqual(onDisk().teams, ["Front of House", "Broadcast"]);
  });

  test("an explicit empty list clears that one, and only that one", async () => {
    // NOT the same as omitting it: [] means "no note feeds the checklist from
    // this side", so it has to stay writable or the picker's way back to none
    // would silently do nothing.
    await save({ teams: [] });
    assert.deepEqual(onDisk(), { categories: ["Audio Notes", "Video Notes"], teams: [] });
  });

  test("a body naming neither list is refused", async () => {
    const before = onDisk();
    const out = await save({});
    assert.equal(out.status, 400);
    assert.deepEqual(onDisk(), before, "a refused body still reached the store");
  });

  test("a list that is not a list of strings is refused, and changes nothing", async () => {
    // Both lists are optional. "Optional" must not have quietly become
    // "unvalidated" — this is the LAN-facing surface, and the old filter turned
    // every one of these into a silent [].
    const before = onDisk();
    const bodies = [
      { categories: "Audio Notes" },
      { categories: [1, 2] },
      { teams: "Front of House" },
      { teams: [null] },
      { categories: ["Audio Notes"], teams: 7 },
    ];
    for (const body of bodies) {
      const out = await save(body);
      assert.equal(out.status, 400, `accepted ${JSON.stringify(body)}`);
    }
    assert.deepEqual(onDisk(), before, "a refused body still reached the store");
  });

  test("a list past the bounds is refused, and changes nothing", async () => {
    // One 6.7 MB POST once bloated settings.json and every /api/state broadcast for good.
    const before = onDisk();
    const many = Array.from({ length: MAX_CHECKLIST_NAMES + 1 }, (_, i) => `Notes ${i}`);
    const bodies = [
      { categories: many },
      { teams: many },
      { categories: ["x".repeat(MAX_CHECKLIST_NAME_LENGTH + 1)] },
      { teams: ["Front of House\n[updater] forged"] },
    ];
    for (const body of bodies) {
      const out = await save(body);
      assert.equal(out.status, 400, `accepted ${JSON.stringify(body).slice(0, 80)}`);
    }
    assert.deepEqual(onDisk(), before, "a refused body still reached the store");
    // The bounds themselves are still writable.
    const most = { categories: many.slice(1), teams: ["y".repeat(MAX_CHECKLIST_NAME_LENGTH)] };
    assert.equal((await save(most)).status, 200);
    assert.deepEqual(onDisk(), most);
  });

  test("a name stored before the bounds does not block a later save that keeps it", async () => {
    const { stageController } = await import("./stage-controller.js");
    const old = "o".repeat(MAX_CHECKLIST_NAME_LENGTH + 1);
    await stageController.setChecklistSources({ categories: [old] });
    assert.equal((await save({ categories: [old, "Audio Notes"] })).status, 200);
    assert.deepEqual(onDisk().categories, [old, "Audio Notes"]);
    // A new name past the bound is still refused.
    assert.equal((await save({ categories: [old, "n".repeat(MAX_CHECKLIST_NAME_LENGTH + 1)] })).status, 400);
  });
});

