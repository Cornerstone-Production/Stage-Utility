// A layout save keeps the stored entries that are not layout objects. The
// browser never shows them (use-stage-state.ts leaves them out), so a save of
// what the editor shows is no decision to delete them: setViewLayout puts them
// back, at the top level and inside each container the save still has, and a
// container the save removed takes its own with it. Every id is invented.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import type { View } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DIR = tempDataDir("view-layout-keep-", { home: true });

const place = { x: 0, y: 0, w: 0.2, h: 0.2, z: 1 };
const text = (id: string) => ({ id, ...place, config: { type: "text", text: id } });
const STORED = [
  null,
  { id: "no-config", ...place, config: null },
  text("top"),
  { id: "box", ...place, config: { type: "container" }, children: [5, text("inner")] },
  { id: "gone-box", ...place, config: { type: "container" }, children: ["x"] },
];
fs.writeFileSync(
  path.join(DIR, "views.json"),
  JSON.stringify([{ id: "pad", name: "Pad", kind: "custom", surface: "console", createdAt: "", layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects: STORED } }]),
);

const { stageController } = await import("./stage-controller.js");
const { viewsStore } = await import("./views-store.js");
const { readableObjects } = await import("./layout-walk.js");

describe("a layout save over a stored layout holding entries that are not layout objects", () => {
  test("keeps them where the save still has a place for them", async () => {
    const held = stageController as unknown as { state: { views: View[] }; broadcast: () => void };
    held.broadcast = () => {};
    held.state = { ...held.state, views: await viewsStore.load() };
    // What the editor sends: what it was shown, less the box it deleted.
    const shown = readableObjects(STORED as never).filter((o) => o.id !== "gone-box");
    await stageController.setViewLayout("pad", { version: 1, canvas: { width: 1920, height: 1080 }, objects: shown } as never);
    const saved = JSON.parse(fs.readFileSync(path.join(DIR, "views.json"), "utf8"))[0].layout.objects;
    assert.deepEqual(saved, [text("top"), { ...STORED[3] as object, children: [text("inner"), 5] }, null, STORED[1]]);
  });
});
