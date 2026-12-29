// The layouts migration names roles by id, so the roles it names must be on disk.
// It read the roles, then wrote the layouts and the roles each only if unchanged
// since read: a roles save landing in between left the layouts naming seeded
// roles that were never written. A layout with columnRoles reads as migrated, so
// it was never repaired.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// The migration logs as it runs; nothing here reads it, so it stays off the terminal unless a test fails.
recordConsole();

const TMP = tempDataDir("stage-servicecue-migration-race-", { home: true });
await fs.writeFile(
  path.join(TMP, "servicecue-layouts.json"),
  JSON.stringify([{ id: "l1", name: "Band", columns: ["Audio", "Lights"] }]),
);

const { serviceCueRolesStore } = await import("./servicecue-roles-store.js");
const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");

test("a roles save landing during the migration leaves no layout naming a role that is not stored", async () => {
  // The roles page saves "Audio" between the migration's read of the roles and its write.
  const realLoad = serviceCueRolesStore.load;
  let once = false;
  serviceCueRolesStore.load = async () => {
    const roles = await realLoad();
    if (!once) {
      once = true;
      await serviceCueRolesStore.save([{ id: "r-audio", name: "Audio", members: ["Audio"] }]);
    }
    return roles;
  };
  try {
    await serviceCueLayoutsStore.load();
  } finally {
    serviceCueRolesStore.load = realLoad;
  }
  const layouts = JSON.parse(await fs.readFile(path.join(TMP, "servicecue-layouts.json"), "utf8")) as { columnRoles?: string[] }[];
  const roles = JSON.parse(await fs.readFile(path.join(TMP, "servicecue-roles.json"), "utf8")) as { id: string; name: string }[];
  const stored = new Set(roles.map((r) => r.id));
  const named = layouts.flatMap((l) => l.columnRoles ?? []);
  assert.ok(named.length > 0, "precondition: the layouts were migrated");
  assert.deepEqual(named.filter((id) => !stored.has(id)), [], "a migrated layout names a role that is not stored");
  assert.ok(named.includes("r-audio"), "Audio went to the role the roles page saved");
});
