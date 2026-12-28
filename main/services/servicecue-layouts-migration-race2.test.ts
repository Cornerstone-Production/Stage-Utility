// The layouts migration against a whole-list roles save (the roles page) that
// lands after the migration's roles write and before its layouts write: the
// layouts must not be written naming roles that save removed. A layout with
// columnRoles reads as migrated and is never repaired. Its own process: the
// stores read their files once.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// The migration logs as it runs; nothing here reads it, so it stays off the terminal unless a test fails.
recordConsole();

const TMP = tempDataDir("stage-servicecue-migration-roles-save-", { home: true });
const LAYOUTS = path.join(TMP, "servicecue-layouts.json");
const ROLES = path.join(TMP, "servicecue-roles.json");
await fs.writeFile(LAYOUTS, JSON.stringify([{ id: "l1", name: "Band", columns: ["Audio", "Lights"] }]));
await fs.writeFile(ROLES, "[]");

const { serviceCueRolesStore } = await import("./servicecue-roles-store.js");
const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");
const read = async <T>(file: string) => JSON.parse(await fs.readFile(file, "utf8")) as T;

test("a whole-list roles save landing after the roles write leaves no layout naming a role that is not stored", async () => {
  const realUpdate = serviceCueRolesStore.update;
  let once = false;
  serviceCueRolesStore.update = async (change) => {
    const out = await realUpdate(change);
    if (!once) {
      once = true;
      await serviceCueRolesStore.save([]); // the roles page saves its whole list
    }
    return out;
  };
  try {
    await serviceCueLayoutsStore.load();
  } finally {
    serviceCueRolesStore.update = realUpdate;
  }
  const stored = new Set((await read<{ id: string }[]>(ROLES)).map((r) => r.id));
  const named = (await read<{ columnRoles?: string[] }[]>(LAYOUTS)).flatMap((l) => l.columnRoles ?? []);
  assert.deepEqual(named.filter((id) => !stored.has(id)), [], "a migrated layout names a role that is not stored");
});
