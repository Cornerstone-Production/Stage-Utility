// How the recordings of different service types are told apart, pinned before the
// three copies of that grouping become one: the type a recording belongs to is its
// `serviceTypeId` (null being one bucket of its own), and a tile's name comes from
// the first recording in the group that has one.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { seriesChangeMilestones, typeTrends, type TrendRecording } from "./trends.js";

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2026-01-04T09:00:00Z");

function rec(typeId: string | null, name: string | null, week: number, series: string | null = null): TrendRecording {
  return {
    serviceKey: `${typeId ?? "none"}:${week}`,
    serviceTypeId: typeId,
    serviceTypeName: name,
    serviceDate: new Date(START + week * 7 * DAY).toISOString().slice(0, 10),
    t: START + week * 7 * DAY,
    seriesTitle: series,
    peakOccupancy: 100 + week,
    peakDb: null,
    complete: true,
  };
}

describe("typeTrends tells service types apart", () => {
  test("a tile is named by the first recording that has a name", () => {
    const tiles = typeTrends([rec("a", null, 0), rec("a", "Weekend", 1), rec("a", "Renamed", 2)]);
    assert.deepEqual(tiles.map((t) => [t.serviceTypeId, t.name]), [["a", "Weekend"]]);
  });

  test("a type that never has a name is 'Services'", () => {
    assert.deepEqual(typeTrends([rec("a", null, 0)]).map((t) => t.name), ["Services"]);
  });

  test("a recording with no type id is one tile of its own, with a null id", () => {
    const tiles = typeTrends([rec(null, "Loose", 0), rec("a", "Weekend", 0), rec(null, null, 1)]);
    assert.deepEqual(
      tiles.map((t) => [t.serviceTypeId, t.name]).sort((x, y) => String(x[1]).localeCompare(String(y[1]))),
      [[null, "Loose"], ["a", "Weekend"]],
    );
  });
});

describe("seriesChangeMilestones keeps each type's series to itself", () => {
  test("interleaved types do not change each other's series", () => {
    const marks = seriesChangeMilestones([
      rec("a", "A", 0, "One"),
      rec("b", "B", 0, "Other"),
      rec("a", "A", 1, "One"),
      rec("b", "B", 1, "Other"),
      rec("a", "A", 2, "Two"),
      rec(null, null, 0, "Loose"),
      rec(null, null, 1, "Looser"),
    ]);
    assert.deepEqual(
      marks.map((m) => [m.id, m.serviceTypeId, m.label]),
      [
        ["series::none:1", null, "Looser"],
        ["series:a:a:2", "a", "Two"],
      ],
    );
  });
});
