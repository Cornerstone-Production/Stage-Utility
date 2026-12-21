// A bar save that fails is not written by the next one, and a start-up
// migration that fails is not lost by it.
//
// Its own file, written before the store is imported: DataStore caches the first
// read (see bar-config-migration.test.ts), and the migration runs only off a file
// already on disk. The concurrent case, both sets saved at once, is in
// bar-config-store.test.ts.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DIR = tempDataDir("bar-failed-save-");
const FILE = path.join(DIR, "bar-config.json");

/** Written by a build before the service type was its own item: no stamp. */
fs.writeFileSync(FILE, JSON.stringify({ items: ["clock", "plan"], mobileItems: ["plan"] }));

const { barConfigStore } = await import("./bar-config-store.js");
const { tearing } = await import("./fixtures/tear-writes.js");

const onDisk = () => JSON.parse(fs.readFileSync(FILE, "utf8"));
const torn = (body: () => Promise<void>) => tearing((f) => f.includes("bar-config.json"), body);

describe("a bar save that fails", () => {
  test("a start-up migration whose save fails is still served", async () => {
    let failure: Error | null = null;
    await torn(async () => {
      failure = await barConfigStore.init();
    });
    assert.ok(failure, "the torn stamp was not reported");
    assert.deepEqual(barConfigStore.get().items, ["clock", "service-type", "plan"]);
    assert.equal(onDisk().schema, undefined, "the torn stamp reached the disk");
  });

  test("is not written by the next save, which writes the migration the start could not", async () => {
    await torn(async () => {
      await assert.rejects(barConfigStore.set({ items: ["clock"] }));
    });
    assert.deepEqual(barConfigStore.get().items, ["clock", "service-type", "plan"], "a save that failed is served as saved");

    await barConfigStore.set({ mobileItems: ["live-timer"] });
    const file = onDisk();
    assert.deepEqual(file.items, ["clock", "service-type", "plan"], "the failed desktop save landed with the phone save, or the migration was lost");
    assert.deepEqual(file.mobileItems, ["live-timer"]);
    assert.equal(file.schema, 1);
  });
});
