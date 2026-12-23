// A presets.json entry that is not a saved layout.
//
// A hand edit or an old restore can leave `null` (or any non-record) in the list.
// The list route already skipped such an entry (readablePresets), but every other
// reader of the list read `.id` off it: rename, reorder, delete, overwrite, recall
// and a board made from ANY saved layout threw "Cannot read properties of null
// (reading 'id')" and answered 500.
//
// Each case drives the real controller over a real presets.json on a temp data dir
// and reads the file back: the bad entry is skipped by every reader, said once on
// the [slots] line readablePresets says it on, and KEPT in the file by every save,
// as this repo never deletes an operator's data to tidy up. An entry that is a
// record with no id never threw, and is pinned here as kept too.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { captureConsole } from "./fixtures/capture-console.js";
import type { Slot, SlotPreset, StageState } from "../types/stage.js";

const DATA = tempDataDir("preset-bad-entry-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { presetsStore } = await import("./presets-store.js");
const { readablePresets, resetSkippedSlotLog } = await import("./slot-shape.js");

const ctl = stageController as unknown as { state: StageState };

const slot = (id: string, channel: string) =>
  ({
    id,
    channel,
    order: 0,
    link: { kind: "pco", matchBy: "position", positions: [{ name: "Vocals" }] },
    deviceBinding: null,
    device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
  }) as unknown as Slot;

const FIRST = { id: "p1", name: "First", slots: [slot("a", "01")], createdAt: "2026-12-01T00:00:00.000Z" };
const NO_ID = { name: "No id", slots: [], createdAt: "2026-12-01T00:00:00.000Z" };
const SECOND = { id: "p2", name: "Second", slots: [slot("b", "02")], createdAt: "2026-12-01T00:00:00.000Z" };
/** As a hand edit leaves it: a null between two saved layouts, and one with no id. */
const FILE = [FIRST, null, NO_ID, SECOND];

const onDisk = async (): Promise<unknown[]> => JSON.parse(await fs.readFile(path.join(DATA, "presets.json"), "utf-8")) as unknown[];

/** The bad entries are still in the file, exactly as they were. */
async function assertKept(what: string): Promise<void> {
  const file = await onDisk();
  assert.equal(file.filter((e) => e === null).length, 1, `${what}: the null entry was dropped from presets.json: ${JSON.stringify(file)}`);
  assert.equal(file.filter((e) => JSON.stringify(e) === JSON.stringify(NO_ID)).length, 1, `${what}: the entry with no id was dropped or changed: ${JSON.stringify(file)}`);
}

let viewId = "";
before(async () => {
  ctl.state = { ...ctl.state, serviceTypeId: "1001", planId: null, planMode: "manual" };
  viewId = (await stageController.createView("Stage left", "slots")).views.at(-1)!.id;
});

beforeEach(async () => {
  await presetsStore.save(FILE as unknown as SlotPreset[]);
});

const ops: { name: string; run: () => Promise<unknown>; check?: (file: unknown[]) => void }[] = [
  {
    name: "rename",
    run: () => stageController.renamePreset("p2", "Renamed"),
    check: (file) => assert.equal((file[3] as { name: string }).name, "Renamed"),
  },
  {
    name: "overwrite",
    run: () => stageController.overwritePreset("p2", "", [slot("c", "03")]),
    check: (file) => assert.deepEqual((file[3] as { slots: Slot[] }).slots.map((s) => s.channel), ["03"]),
  },
  {
    name: "delete",
    run: () => stageController.deletePreset("p2"),
    check: (file) => assert.deepEqual(file, [FIRST, null, NO_ID]),
  },
  {
    name: "reorder",
    run: () => stageController.reorderPresets(["p2", "p1"]),
    // The saved layouts move, the one with no id after those named, as it always
    // did; the entry that is not one stays where it was.
    check: (file) => assert.deepEqual(file, [SECOND, null, FIRST, NO_ID]),
  },
  { name: "check it exists", run: () => stageController.requirePreset("p2") },
  { name: "recall", run: () => stageController.applyPreset(viewId, "p2", { kind: "default", serviceTypeId: "1001" }) },
  { name: "make a board from it", run: () => stageController.createBoard("From second", { presetId: "p2" }) },
  {
    name: "save a new one",
    run: () => stageController.importPreset("Imported", [slot("d", "04")]),
    check: (file) => assert.equal((file.at(-1) as { name: string }).name, "Imported"),
  },
];

describe("a saved layout beside an entry that is not one", () => {
  for (const op of ops) {
    it(`${op.name} works, and keeps the bad entries in presets.json`, async (t) => {
      captureConsole(t, "log", "warn", "error");
      await op.run();
      await assertKept(op.name);
      op.check?.(await onDisk());
    });
  }

  it("says a null entry once a boot, in one line, across the boot check, three list reads and a rename", async (t) => {
    // The boot's stored-file check and the readers each said it, in their own words.
    resetSkippedSlotLog();
    const lines = captureConsole(t, "log", "warn", "error");
    const { configSnapshot } = await import("./config-snapshot.js");
    await configSnapshot.checkOnDisk();
    for (let i = 0; i < 3; i++) readablePresets(await stageController.listPresets());
    await stageController.renamePreset("p2", "Renamed");
    const said = lines.filter((l) => /preset|saved layout/i.test(l) && /null/.test(l));
    assert.deepEqual(said, ["[slots] presets.json entry 2 is null, not a saved layout, and is left out; it stays saved as it is"]);
  });

  it("reorder keeps two saved layouts that share an id, or have none, rather than one of each", async (t) => {
    // Keyed by id, the reorder kept only the last of each: a save that deleted
    // saved layouts.
    captureConsole(t, "log", "warn", "error");
    const twin = { ...FIRST, name: "First, again" };
    const noIdToo = { ...NO_ID, name: "No id either" };
    await presetsStore.save([NO_ID, FIRST, noIdToo, twin, SECOND] as unknown as SlotPreset[]);
    await stageController.reorderPresets(["p2", "p1"]);
    assert.deepEqual(await onDisk(), [SECOND, FIRST, twin, NO_ID, noIdToo]);
  });

  it("refuses a saved layout that is not there as missing, not as a crash", async (t) => {
    captureConsole(t, "log", "warn", "error");
    await assert.rejects(stageController.renamePreset("gone", "x"), { message: "That saved layout no longer exists." });
    await assertKept("a refused rename");
  });

  it("says each bad entry once, on the line the list says it on, however many readers meet it", async (t) => {
    resetSkippedSlotLog();
    const lines = captureConsole(t, "log", "warn", "error");
    // The list route's read, then every other reader.
    readablePresets(await stageController.listPresets());
    for (const op of ops) {
      await presetsStore.save(FILE as unknown as SlotPreset[]);
      await op.run();
    }
    // A delete before it moves it up the list: still the same entry, not said again.
    await presetsStore.save(FILE as unknown as SlotPreset[]);
    await stageController.deletePreset("p1");
    readablePresets(await stageController.listPresets());
    const said = lines.filter((l) => l.includes("presets.json entry"));
    assert.deepEqual(said, ["[slots] presets.json entry 2 is null, not a saved layout, and is left out; it stays saved as it is"]);
  });
});
