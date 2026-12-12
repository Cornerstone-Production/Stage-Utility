// A screen edit that waited behind a remove of that screen answers "not found".
//
// commitOutputPatch looked the screen up inside the outputs write queue only for
// a caller that passed a `check` (the link and the view); every other setter
// checked the screen existed before it queued. A rename, a flag, groups, text
// size, rotation or video mode asked while a remove of the same screen was ahead
// of it in the queue then ran after the screen was gone: it wrote settings.json,
// logged the change and answered 200, having changed nothing. Looked up in the
// write's own turn, it is refused instead.
//
// Driven through the real controller and asserted against settings.json and the
// log line, because those are what an operator reads afterwards.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-out-patch-removed-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

type Mutable = {
  state: { views: unknown[]; outputs: { id: string; name: string; viewId: string | null; textSize?: number }[]; [k: string]: unknown };
  broadcast: () => void;
  recomputeResolved: () => void;
};
const ctl = stageController as unknown as Mutable;
ctl.broadcast = () => {};
ctl.recomputeResolved = () => {};

function outputOf(id: string): { textSize?: number; rotation?: number; videoMode?: string } {
  return ctl.state.outputs.find((o) => o.id === id) as { textSize?: number; rotation?: number; videoMode?: string };
}

async function outputsOnDisk(): Promise<{ id: string; name: string }[]> {
  const raw = JSON.parse(await fs.readFile(path.join(TMP, "settings.json"), "utf8")) as {
    outputs?: { id: string; name: string }[];
  };
  return raw.outputs ?? [];
}

// Every setter that ends in commitOutputPatch, so a new one added the same way is
// caught by the same shape. Each value differs from what the screen holds, so a
// setter's own "already so" shortcut cannot answer before the write.
const SETTERS: [name: string, call: (id: string) => Promise<unknown>][] = [
  ["rename", (id) => stageController.renameOutput(id, "Foyer")],
  ["slug", (id) => stageController.setOutputSlug(id, "foyer")],
  ["view", (id) => stageController.setOutputView(id, null)],
  ["blackout", (id) => stageController.setOutputBlackout(id, true)],
  ["locked", (id) => stageController.setOutputLocked(id, true)],
  ["hideTopBar", (id) => stageController.setOutputHideTopBar(id, true)],
  ["allowHls", (id) => stageController.setOutputAllowHls(id, false)],
  ["groups", (id) => stageController.setOutputGroups(id, [])],
  ["textSize", (id) => stageController.setOutputTextSize(id, 150)],
  ["rotation", (id) => stageController.setOutputRotation(id, 90)],
  ["videoMode", (id) => stageController.setOutputVideoMode(id, "1080p50")],
  // The value the screen already has: the "already so" shortcut answered 200
  // before it queued, for a screen a remove ahead of it had taken.
  ["rotation, unchanged", (id) => stageController.setOutputRotation(id, 0)],
  ["videoMode, unchanged", (id) => stageController.setOutputVideoMode(id, "1080p59.94")],
];

// Two edits in one turn, the second putting back what the first changed. The
// "already so" compare ran before the queue, against the value before the first
// landed, so the second wrote nothing and the screen kept the first.
describe("two edits of one field in one turn", () => {
  const CASES: [name: string, first: () => Promise<unknown>, back: () => Promise<unknown>, read: () => unknown, was: unknown][] = [
    ["textSize", () => stageController.setOutputTextSize("display-1", 150), () => stageController.setOutputTextSize("display-1", 100), () => outputOf("display-1").textSize, 100],
    ["rotation", () => stageController.setOutputRotation("display-1", 90), () => stageController.setOutputRotation("display-1", 0), () => outputOf("display-1").rotation ?? 0, 0],
    ["videoMode", () => stageController.setOutputVideoMode("display-1", "1080p50"), () => stageController.setOutputVideoMode("display-1", "1080p59.94"), () => outputOf("display-1").videoMode ?? "1080p59.94", "1080p59.94"],
  ];
  for (const [name, first, back, read, was] of CASES) {
    it(`${name}: the second, which puts it back, is the one the screen keeps`, async (t) => {
      captureConsole(t, "log");
      ctl.state = {
        ...ctl.state,
        views: [],
        outputs: [{ id: "display-1", name: "Primary", viewId: null, textSize: 100 }],
      };
      await Promise.all([first(), back()]);
      assert.equal(read(), was, `${name}: the screen kept the first value though the second put it back`);
    });
  }
});

describe("a screen edit queued behind a remove of that screen", () => {
  for (const [name, call] of SETTERS) {
    it(`${name}: answers not found, logs nothing for it and writes nothing back`, async (t) => {
      ctl.state = {
        ...ctl.state,
        views: [],
        outputs: [
          { id: "display-1", name: "Primary", viewId: null },
          { id: "display-2", name: "Lobby", viewId: null },
        ],
      };
      const lines = captureConsole(t, "log");
      // Both asked in one turn: the edit joins the queue behind the remove.
      const removing = stageController.removeOutput("display-2");
      const editing = call("display-2");
      await removing;
      await assert.rejects(editing, /not found/, `${name}: answered as saved for a screen that is gone`);
      assert.deepEqual(
        lines.filter((l) => l.includes("display-2") && !l.includes("removeOutput")),
        [],
        `${name}: an edit that changed nothing was logged`,
      );
      assert.deepEqual((await outputsOnDisk()).map((o) => `${o.id}:${o.name}`), ["display-1:Primary"]);
    });
  }
});
