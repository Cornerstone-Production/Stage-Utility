// The layouts migration retries when a roles save keeps landing between its roles
// write and its layouts write, and gives up after three attempts, leaving the
// layouts unmigrated on disk to try again on the next read, and saying so once.
// Its own process: the stores read their files once.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-servicecue-migration-retry-", { home: true });
const LAYOUTS = path.join(TMP, "servicecue-layouts.json");
const LEGACY = [{ id: "l1", name: "Band", columns: ["Audio", "Lights"] }];
await fs.writeFile(LAYOUTS, JSON.stringify(LEGACY));
await fs.writeFile(path.join(TMP, "servicecue-roles.json"), "[]");

const { serviceCueRolesStore } = await import("./servicecue-roles-store.js");
const { serviceCueLayoutsStore } = await import("./servicecue-layouts-store.js");

/** Run a load with a whole-list roles save landing after each of the first
 *  `races` roles writes. Returns what load answered, the roles writes made, and the lines. */
async function loadRacing(races: number) {
  const realUpdate = serviceCueRolesStore.update;
  let writes = 0;
  serviceCueRolesStore.update = async (change) => {
    const out = await realUpdate(change);
    writes++;
    if (writes <= races) await serviceCueRolesStore.save([]);
    return out;
  };
  try {
    let result: Awaited<ReturnType<typeof serviceCueLayoutsStore.load>> = [];
    const lines = await captureConsoleDuringAsync(["log", "warn", "error"], async () => {
      result = await serviceCueLayoutsStore.load();
    });
    return { result, writes, lines };
  } finally {
    serviceCueRolesStore.update = realUpdate;
  }
}

test("three races in a row: it gives up after three attempts, leaving the layouts unmigrated, and says so once", async () => {
  const { result, writes, lines } = await loadRacing(3);
  assert.equal(writes, 3, "three attempts");
  assert.ok(result.every((l) => !l.columnRoles), "the answer is the unmigrated list");
  assert.deepEqual(JSON.parse(await fs.readFile(LAYOUTS, "utf8")), LEGACY, "a layout was written naming roles that are not stored");
  assert.equal(lines.filter((l) => /roles kept changing/.test(l)).length, 1, lines.join("\n"));
  assert.equal(lines.filter((l) => /migrated saved layouts/.test(l)).length, 0);
});

test("two races, then quiet: the third attempt migrates", async () => {
  const { writes, lines } = await loadRacing(2);
  assert.equal(writes, 3);
  const stored = new Set((JSON.parse(await fs.readFile(path.join(TMP, "servicecue-roles.json"), "utf8")) as { id: string }[]).map((r) => r.id));
  const named = (JSON.parse(await fs.readFile(LAYOUTS, "utf8")) as { columnRoles?: string[] }[]).flatMap((l) => l.columnRoles ?? []);
  assert.ok(named.length > 0, "the layouts were migrated");
  assert.deepEqual(named.filter((id) => !stored.has(id)), []);
  assert.equal(lines.filter((l) => /migrated saved layouts/.test(l)).length, 1, lines.join("\n"));
});
