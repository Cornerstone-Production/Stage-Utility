// patch-view-model.test.ts — /patch reads a sheet the way the server answers it.
//
// GET /api/patch answers patch.json read by readSheetShape (main/services/patch-shape.ts). A
// stored endpoint field that is not text (an owner of 1 or a list, from a hand edit or a restore)
// once threw in withOwnerHeadings' trim and blanked the page; the reader reads a number as its
// digits and leaves anything else out, so the view takes the sheet as the server hands it over.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { readSheetShape } from "@main/services/patch-shape";

import { matchesQuery, withOwnerHeadings } from "./patch-view-model.js";

describe("the /patch view on a stored value that is not text", () => {
  test("headings and the filter read the sheet the server answers", () => {
    const stored = {
      id: "s1",
      name: "Analog",
      devices: [{ id: "r1", name: "Stage rack", kind: "rack", inputs: 8, outputs: 0 }],
      endpoints: [
        { rackId: "r1", dir: "in", index: 1, label: "Kick", owner: 1 },
        { rackId: "r1", dir: "in", index: 3, label: "Hat", owner: ["Drums"] },
        { rackId: "r1", dir: "in", index: 2, label: "Snare", owner: "Drums" },
      ],
    };
    const sheet = readSheetShape(stored);
    assert.deepEqual(
      withOwnerHeadings(sheet.endpoints).map((r) => r.heading),
      ["1", undefined, "Drums"],
    );
    assert.deepEqual(
      sheet.endpoints.filter((e) => matchesQuery(e, "snare")).map((e) => e.index),
      [2],
    );
  });
});
