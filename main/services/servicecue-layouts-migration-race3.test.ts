// The layouts migration against an operator's layouts save that lands before
// its layouts write: the migration must not write over it, and must not say it
// migrated when it wrote nothing. Its own process: the stores read their files once.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const said = recordConsole();

const TMP = tempDataDir("stage-servicecue-migration-layouts-save-", { home: true });
const LAYOUTS = path.join(TMP, "servicecue-layouts.json");
const ROLES = path.join(TMP, "servicecue-roles.json");
await fs.writeFile(LAYOUTS, JSON.stringify([{ id: "l1", name: "Band", columns: ["Audio", "Lights"] }]));
await fs.writeFile(ROLES, "[]");

const { serviceCueRolesStore } = await import("./servicecue-roles-store.js");
const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");
const read = async <T>(file: string) => JSON.parse(await fs.readFile(file, "utf8")) as T;

test("a layouts save landing during the migration is not written over, and the migration does not say it migrated", async () => {
  const realUpdate = serviceCueRolesStore.update;
  let once = false;
  const mine = [{ id: "mine", name: "Saved meanwhile", columnRoles: [] }];
  serviceCueRolesStore.update = async (change) => {
    const out = await realUpdate(change);
    if (!once) {
      once = true;
      await serviceCueLayoutsStore.save(mine as never); // an operator's save lands first
    }
    return out;
  };
  said.lines.length = 0;
  try {
    await serviceCueLayoutsStore.load();
  } finally {
    serviceCueRolesStore.update = realUpdate;
  }
  assert.deepEqual((await read<{ id: string }[]>(LAYOUTS)).map((l) => l.id), ["mine"], "the migration wrote over a save");
  // The save above ran its own migration of the legacy file first, and said so once.
  const lines = said.text("log", "warn", "error");
  assert.equal(lines.filter((l) => /migrated saved layouts/.test(l)).length, 1, lines.join("\n"));
});
