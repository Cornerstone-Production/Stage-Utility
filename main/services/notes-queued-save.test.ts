import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// What an import and an export do with the notes a console is saving.
const DIR = tempDataDir("su-notes-queued-");

const { viewsStore } = await import("./views-store.js");
const { notesStore } = await import("./notes-store.js");
const { applyViewBundle } = await import("./view-import.js");
const { buildViewBundle } = await import("./view-export.js");
const { stageController } = await import("./stage-controller.js");
const { oscManager } = await import("./osc-manager.js");
const { rosstalkManager } = await import("./rosstalk-manager.js");

after(() => {
  oscManager.stop();
  rosstalkManager.stopAll();
});

const layout = {
  version: 1, canvas: { width: 1920, height: 1080 },
  objects: [{ id: "n1", x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "notes" } }],
};
const notesView = { id: "view-1", name: "Notes", kind: "custom", createdAt: 0, layout };

const bundle = () => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.0.0",
  createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
  views: [{ ...notesView, id: "view-x", name: "Imported" }],
  sideData: { slots: {}, notes: { n1: { text: "from the file" } }, serviceCueLayouts: [] },
  targets: { osc: [], rosstalk: [] },
  images: {},
});

const onDisk = async (): Promise<Record<string, { text?: string }>> =>
  JSON.parse(await fs.readFile(path.join(DIR, "notes.json"), "utf-8")) as Record<string, { text?: string }>;

beforeEach(async () => {
  await viewsStore.save([notesView] as never);
  await stageController.reloadViews();
  await stageController.setNotes("n1", { text: "before" });
});

describe("a note whose save is still being written", () => {
  test("is in an export started meanwhile", async () => {
    // The export reads through the store's write queue. Read from the
    // in-memory copy, which a save updates only once it has landed, the file
    // carried the text from before the edit.
    const saving = stageController.setNotes("n1", { text: "typed during the export" });
    const exported = await buildViewBundle("view-1");
    await saving;
    assert.deepEqual(exported.sideData.notes, { n1: { text: "typed during the export" } });
  });

  test("is kept, in memory and on disk, beside an import and an export", async () => {
    // Each order: the save queued before the import and export start, and between them.
    for (const order of ["save-first", "save-between"]) {
      const text = `typed, ${order}`;
      let saving: Promise<unknown> | undefined;
      if (order === "save-first") saving = stageController.setNotes("n1", { text });
      const importing = applyViewBundle(bundle());
      if (order === "save-between") saving = stageController.setNotes("n1", { text });
      const exporting = buildViewBundle("view-1");
      await Promise.all([saving, importing, exporting]);

      assert.equal(notesStore.get("n1").text, text, `${order}: the edit was lost from memory`);
      assert.equal(stageController.getState().notesByObject.n1?.text, text, `${order}: the broadcast lost the edit`);
      assert.equal((await onDisk()).n1?.text, text, `${order}: the edit was lost on disk`);
    }
  });
});

describe("an imported view's notes", () => {
  test("reach the state every console is sent, without a restart", async () => {
    const report = await applyViewBundle(bundle());
    await stageController.reloadViews();
    const imported = stageController.getState().views.find((v) => v.id === report.views[0]?.id);
    const objectId = imported?.layout?.objects[0]?.id;
    assert.ok(objectId && objectId !== "n1", "the imported object did not get an id of its own");
    assert.deepEqual(stageController.getState().notesByObject[objectId], { text: "from the file" });
  });
});
