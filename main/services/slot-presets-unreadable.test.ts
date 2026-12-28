// A saved-layout entry that is not a record is left out of readablePresets, and
// like every other skip in slot-shape.ts it says so on a [slots] line.

import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";
import { captureConsole } from "./fixtures/capture-console.js";
import { readablePresets, resetSkippedSlotLog } from "./slot-shape.js";
import type { SlotPreset } from "../types/stage.js";

beforeEach(() => resetSkippedSlotLog());

it("a non-record entry is left out and logged once", (t) => {
  const lines = captureConsole(t, "warn");
  const good = { id: "p1", name: "Sunday", slots: [] } as unknown as SlotPreset;
  const input = [null, 7, "oops", [], good] as unknown as SlotPreset[];
  assert.deepEqual(readablePresets(input), [good]);
  assert.equal(lines.length, 4, lines.join("\n"));
  for (const l of lines) assert.match(l, /^\[slots\] presets.json entry \d is .+, not a saved layout/);
  // The same bad entries on the next read are not said again.
  readablePresets(input);
  assert.equal(lines.length, 4, "said again on a second read");
});
