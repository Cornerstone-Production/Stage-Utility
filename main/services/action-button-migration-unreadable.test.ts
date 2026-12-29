// The Run an action migration when automation-rules.json cannot be read.
//
// Its own file (and so its own process and data dir) because a store that failed
// its first read refuses saves until the server restarts: nothing after this test
// could save a rule.
//
// An unreadable file reads as NO rules, and writing over that is how an operator's
// cues are lost. So nothing converts, nothing is saved, the flag stays unset, and
// the one line says why in the store's own words, not as a failed save.

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { test } from "node:test";

import type { Output, View } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("action-button-unreadable-", { home: true });
// A directory where the file should be: readFile fails with EISDIR, not ENOENT, so it
// is "a file we could not read" and not "a first run".
await fs.mkdir(path.join(TMP, "automation-rules.json"), { recursive: true });

const { stageController } = await import("./stage-controller.js");
const { viewsStore } = await import("./views-store.js");
const { automationStore } = await import("./automation-store.js");

type Pass = (views: View[], outputs: Output[]) => Promise<{ views: View[]; outputs: Output[] }>;
const runLoadPass = (stageController as unknown as { applySurfaceMigration: Pass }).applySurfaceMigration.bind(
  stageController,
) as Pass;

test("unreadable rules: one precise line, no view changed", async (t) => {
  const views = [
    {
      id: "v-booth",
      name: "Booth",
      kind: "custom",
      createdAt: "",
      surface: "console",
      layout: {
        version: 1,
        canvas: { width: 1920, height: 1080, background: null, fit: "responsive" },
        objects: [
          { id: "b-rec", x: 0.1, y: 0.1, w: 0.2, h: 0.1, z: 1, config: { type: "action-button", actionId: "obs.record", params: {}, label: "Rec" } },
        ],
      },
    },
  ] as unknown as View[];
  await viewsStore.save(views);
  const said = recordConsole(t);

  const out = await runLoadPass(await viewsStore.load(), []);

  const lines = said.text("log", "error");
  const converted = lines.filter((l) => l.includes("were not converted"));
  assert.equal(converted.length, 1, JSON.stringify(lines));
  assert.match(converted[0]!, /^\[automation\] Run an action buttons were not converted: automation-rules\.json could not be read \(EISDIR\)/);
  assert.equal(converted[0]!.includes("could not be saved"), false, "reported as a failed save, not as what it was");
  // Home is seeded by the same pass, so it is the Booth view alone that is read.
  const typeIn = (list: readonly View[]) => list.find((v) => v.id === "v-booth")?.layout?.objects[0]?.config.type;
  assert.equal(typeIn(out.views), "action-button", "a Button was converted without its rule");
  assert.equal(typeIn(await viewsStore.load()), "action-button");
  assert.equal(automationStore.refusingSaves() !== null, true);
});
