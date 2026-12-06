// Baptism triggers whose save fails are not what the store reads back.
//
// set() changed the store's own object, the one load() hands every reader, and
// then saved it. When the save failed the store put back what it had before,
// which was that same object, already changed: the panel and the timer read
// triggers the file never took, until a restart dropped them. The store's
// update() hands the mutator the current value and keeps it only once the write
// lands, so set() builds a copy there.

import assert from "node:assert/strict";
import { before, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-baptism-triggers-");
const { baptismTriggersStore } = await import("./baptism-triggers-store.js");

before(async () => {
  // Read once, so the failing file is never READ (a failed read refuses every
  // later save for the life of the process: data-store.ts).
  await baptismTriggersStore.all();
});

it("a failed save is not what the store reads back", async (t) => {
  const landed = { testimonyItemId: "item-1", baptismItemId: null };
  await baptismTriggersStore.set("plan-1", landed);
  // A non-empty directory where the file was: the atomic rename fails as a full disk would.
  const file = path.join(TMP, "baptism-triggers.json");
  await fs.rename(file, `${file}.aside`);
  await fs.mkdir(file);
  await fs.writeFile(path.join(file, "keep"), "");
  t.after(async () => {
    await fs.rm(file, { recursive: true, force: true });
    await fs.rename(`${file}.aside`, file);
  });
  await assert.rejects(baptismTriggersStore.set("plan-1", { testimonyItemId: "item-2", baptismItemId: "item-3" }));
  assert.deepEqual(await baptismTriggersStore.get("plan-1"), landed, "the store's copy kept triggers its file never took");
});

it("an entry with neither trigger is dropped, and the others kept", async () => {
  await baptismTriggersStore.set("plan-2", { testimonyItemId: "item-4", baptismItemId: null });
  await baptismTriggersStore.set("plan-1", { testimonyItemId: null, baptismItemId: null });
  assert.equal(await baptismTriggersStore.get("plan-1"), null);
  assert.deepEqual(await baptismTriggersStore.get("plan-2"), { testimonyItemId: "item-4", baptismItemId: null });
});
