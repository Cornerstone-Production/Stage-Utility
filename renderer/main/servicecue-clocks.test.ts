// servicecue-clocks.test.ts — the Clock column: which row anchors the schedule, and how a
// projected start is written in the plan's own zone.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PlanItemDTO } from "../../main/types/pco.js";
import type { RundownCellContext } from "./rundown-table.js";
import { buildServiceCueColumns, computeClocks, type ServiceCueSpec } from "./servicecue-columns.js";

const item = (id: string, title: string, over: Partial<PlanItemDTO> = {}): PlanItemDTO => ({
  id, title, itemType: "item", lengthSec: 60, sequence: 0, notesByCategory: {}, description: null, ...over,
});
const ANCHOR = "2026-03-01T15:00:00.000Z";
const at = (clocks: Map<string, number> | null, id: string) => clocks!.get(id)! - Date.parse(ANCHOR);

describe("computeClocks anchors on the service start", () => {
  for (const title of ["SERVICE START", "  service begin ", "Start of Service"]) {
    test(`a header titled "${title}" is the anchor`, () => {
      const items = [item("pre", "Doors"), item("h", title, { itemType: "header", lengthSec: 0 }), item("a", "Song")];
      const clocks = computeClocks(items, ANCHOR);
      assert.equal(at(clocks, "h"), 0);
      assert.equal(at(clocks, "a"), 0);
      assert.equal(at(clocks, "pre"), -60_000);
    });
  }

  test("a non-header with the same title is not an anchor", () => {
    const items = [item("a", "Song"), item("x", "SERVICE START"), item("b", "Song")];
    assert.equal(at(computeClocks(items, ANCHOR), "a"), 0);
  });

  test("with no header, the first 'during' item anchors, and failing that the first item", () => {
    const during = [item("a", "x", { servicePosition: "pre" }), item("b", "y", { servicePosition: "during" })];
    assert.equal(at(computeClocks(during, ANCHOR), "b"), 0);
    assert.equal(at(computeClocks(during, ANCHOR), "a"), -60_000);
    assert.equal(at(computeClocks([item("a", "x"), item("b", "y")], ANCHOR), "a"), 0);
  });

  test("no anchor time, an unreadable one, or no items is null", () => {
    assert.equal(computeClocks([item("a", "x")], null), null);
    assert.equal(computeClocks([item("a", "x")], "nonsense"), null);
    assert.equal(computeClocks([], ANCHOR), null);
  });
});

describe("the Clock column", () => {
  const ctx = {} as RundownCellContext;
  const spec = { columns: [], showClock: true, showLength: false, showKey: false, showBpm: false, showMeter: false, showArrangement: false, showItemNotes: false, showTotalTime: false, showMaxSpl: false } as ServiceCueSpec;

  test("writes each projected start with seconds, in the plan's zone", () => {
    const items = [item("a", "Song")];
    const col = buildServiceCueColumns(spec, computeClocks(items, ANCHOR), "UTC").find((c) => c.key === "clock")!;
    const utc = String(col.render(items[0], ctx));
    assert.match(utc, /^\d{1,2}:00:00/, utc);
    const chicago = String(buildServiceCueColumns(spec, computeClocks(items, ANCHOR), "America/Chicago").find((c) => c.key === "clock")!.render(items[0], ctx));
    assert.match(chicago, /^\d{1,2}:00:00/);
    assert.notEqual(utc, chicago);
  });

  test("a row with no projection renders empty", () => {
    const col = buildServiceCueColumns(spec, computeClocks([item("a", "x")], ANCHOR), "UTC").find((c) => c.key === "clock")!;
    assert.equal(col.render(item("not-in-clocks", "x"), ctx), "");
  });
});
