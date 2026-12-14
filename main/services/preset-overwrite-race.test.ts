// Overwriting a saved layout that a delete removed in the meantime is a 404, not
// a 200 answering a list without it: the check that it exists runs on the list
// the write is built on, inside the store's queue.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-preset-overwrite-race-", { home: true });
const { stageController, SlotsNotFoundError } = await import("./stage-controller.js");

const slot = (id: string) => ({ id, channel: "01", order: 0 }) as never;

test("an overwrite racing a delete of the same layout is refused as not found, and writes nothing back", async () => {
  const [made] = await stageController.importPreset("Kept", [slot("a")]);
  // The delete is queued first; the overwrite's check runs while it is still on
  // its way to disk.
  const deleting = stageController.deletePreset(made!.id);
  const overwriting = stageController.overwritePreset(made!.id, "", [slot("b")]);
  await deleting;
  await assert.rejects(overwriting, (err: Error & { status?: number }) => {
    assert.ok(err instanceof SlotsNotFoundError, String(err));
    assert.equal(err.status, 404);
    return true;
  });
  const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "presets.json"), "utf8")) as { id: string }[];
  assert.ok(!onDisk.some((p) => p.id === made!.id), "the deleted layout came back");
});
