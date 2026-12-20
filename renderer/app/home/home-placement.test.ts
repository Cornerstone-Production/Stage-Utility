// The grid engine, in coordinates.
//
// Every test here is a thing an operator does to a dashboard: leave a gap, drop
// a widget onto another one, drop into empty space far below. The point of the
// feature is that a gap SURVIVES — so most of these are checking that nothing
// helpfully tidies it away.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import type { LayoutObject } from "@main/types/views";
import { removeCard, visibleCards, withUniqueIds } from "./home-cards.js";
import {
  addNewCard,
  boxesForPage,
  boxesOf,
  clampCol,
  overlaps,
  placeAt,
  pushAway,
  resetPlacement,
  resizeCard,
  rowsNeeded,
  type Box,
} from "./home-placement.js";

/** A card of a given size, optionally placed by hand. */
const card = (
  id: string,
  size: "s" | "m" | "l" | "xl" | "tall",
  at?: { col: number; row: number },
): LayoutObject =>
  ({
    id,
    x: 0, y: 0, w: 0.5, h: 0.2, z: 1,
    home: { size, ...(at ?? {}) },
    config: { type: "home-spl" },
  }) as LayoutObject;

const at = (boxes: readonly Box[], id: string) => boxes.find((b) => b.id === id)!;

describe("a page nobody has arranged", () => {
  test("flows exactly as the packed grid always did", () => {
    // Three Smalls fill the first row, the fourth starts the second. If this
    // changed, every Home on disk would rearrange itself on upgrade.
    const boxes = boxesOf([card("a", "s"), card("b", "s"), card("c", "s"), card("d", "s")]);
    assert.deepEqual(
      boxes.map((b) => [b.col, b.row]),
      [[1, 1], [2, 1], [3, 1], [1, 2]],
    );
  });

  test("a Large leaves a 1-wide column that two Smalls complete", () => {
    // The tiling the sizes were chosen for, and the reason Small is 1x1.
    const boxes = boxesOf([card("big", "l"), card("a", "s"), card("b", "s")]);
    assert.deepEqual(at(boxes, "big"), { id: "big", col: 1, row: 1, w: 2, h: 2 });
    assert.deepEqual(at(boxes, "a"), { id: "a", col: 3, row: 1, w: 1, h: 1 });
    assert.deepEqual(at(boxes, "b"), { id: "b", col: 3, row: 2, w: 1, h: 1 });
  });
});

describe("a card placed by hand", () => {
  test("sits where it was put, gap and all", () => {
    // THE feature. Row 4 with nothing above it is not a mistake to correct.
    const boxes = boxesOf([card("a", "s", { col: 2, row: 4 })]);
    assert.deepEqual(at(boxes, "a"), { id: "a", col: 2, row: 4, w: 1, h: 1 });
  });

  test("flowing cards route around it rather than through it", () => {
    const boxes = boxesOf([card("flow", "m"), card("pinned", "s", { col: 1, row: 1 })]);
    assert.deepEqual(at(boxes, "pinned"), { id: "pinned", col: 1, row: 1, w: 1, h: 1 });
    // The Medium is 2 wide and cannot start at column 2 of a 3-wide row beside a
    // card at column 1... it can: columns 2 and 3. That is the first fit.
    assert.deepEqual(at(boxes, "flow"), { id: "flow", col: 2, row: 1, w: 2, h: 1 });
  });

  test("a placement wider than the grid is pulled back inside it", () => {
    // Column 3 with a 2-wide card would hang off the edge, and CSS would silently
    // add a fourth column to hold it.
    assert.equal(clampCol(3, 2), 2);
    assert.equal(clampCol(9, 1), 3);
    assert.equal(clampCol(0, 1), 1);
    const boxes = boxesOf([card("wide", "m", { col: 3, row: 1 })]);
    assert.equal(at(boxes, "wide").col, 2);
  });
});

describe("dropping onto something", () => {
  test("what was there is pushed down, not covered", () => {
    const cards = [card("a", "s", { col: 1, row: 1 }), card("b", "s", { col: 1, row: 2 })];
    const boxes = pushAway(boxesOf(cards), { id: "a", col: 1, row: 2, w: 1, h: 1 });
    assert.deepEqual(at(boxes, "a"), { id: "a", col: 1, row: 2, w: 1, h: 1 });
    assert.deepEqual(at(boxes, "b"), { id: "b", col: 1, row: 3, w: 1, h: 1 });
  });

  test("the push cascades through whatever it lands on", () => {
    const cards = [
      card("a", "s", { col: 1, row: 1 }),
      card("b", "s", { col: 1, row: 2 }),
      card("c", "s", { col: 1, row: 3 }),
    ];
    const boxes = pushAway(boxesOf(cards), { id: "a", col: 1, row: 2, w: 1, h: 1 });
    assert.equal(at(boxes, "b").row, 3);
    assert.equal(at(boxes, "c").row, 4, "the third card must move too, or b lands on it");
  });

  test("a card in another column is left alone", () => {
    // A push that moved the whole page would make every drop feel like a shuffle.
    const cards = [card("a", "s", { col: 1, row: 1 }), card("side", "s", { col: 3, row: 2 })];
    const boxes = pushAway(boxesOf(cards), { id: "a", col: 1, row: 2, w: 1, h: 1 });
    assert.deepEqual(at(boxes, "side"), { id: "side", col: 3, row: 2, w: 1, h: 1 });
  });

  test("nothing ends up overlapping anything", () => {
    // The invariant the cascade exists for, asserted directly.
    const cards = [
      card("xl", "xl", { col: 1, row: 1 }),
      card("a", "s", { col: 1, row: 3 }),
      card("b", "m", { col: 2, row: 3 }),
      card("c", "l", { col: 1, row: 4 }),
    ];
    const boxes = pushAway(boxesOf(cards), { id: "a", col: 1, row: 1, w: 1, h: 1 });
    for (const x of boxes) {
      for (const y of boxes) {
        if (x.id === y.id) continue;
        assert.ok(!overlaps(x, y), `${x.id} and ${y.id} overlap after a push`);
      }
    }
  });
});

const noOverlap = (boxes: readonly Box[], when: string) => {
  for (const x of boxes) {
    for (const y of boxes) {
      if (x.id !== y.id) assert.ok(!overlaps(x, y), `${x.id} and ${y.id} overlap ${when}`);
    }
  }
};

describe("resizing a card placed by hand", () => {
  // The bug: a placed Medium grown to Tall where it stood drew straight over the
  // cards below and beside it, because only drops pushed anything.
  const page = () => [
    card("timer", "m", { col: 1, row: 1 }),
    card("side", "s", { col: 3, row: 1 }),
    card("below", "xl", { col: 1, row: 2 }),
  ];

  test("keeps its cell and pushes what it grew onto downward", () => {
    const next = resizeCard(page(), "timer", "tall");
    // The STORED cells, not only the drawn ones: boxesOf also settles overlap
    // when drawing, and would hide a resize that saved two cards on one cell.
    const stored = (id: string) => next.find((o) => o.id === id)!.home;
    assert.deepEqual([stored("timer")?.col, stored("timer")?.row], [1, 1]);
    assert.equal(stored("side")?.row, 5);
    assert.equal(stored("below")?.row, 6);
    const boxes = boxesOf(next);
    assert.deepEqual(at(boxes, "timer"), { id: "timer", col: 1, row: 1, w: 3, h: 4 });
    assert.equal(at(boxes, "side").row, 5);
    assert.equal(at(boxes, "below").row, 6);
    noOverlap(boxes, "after growing a card");
  });

  test("writes the size it was given", () => {
    const next = resizeCard(page(), "timer", "xl");
    assert.equal(next.find((o) => o.id === "timer")!.home?.size, "xl");
  });

  test("a flowing card is only resized: the flow already routes around it", () => {
    const flowing = [card("a", "s"), card("b", "s")];
    const next = resizeCard(flowing, "a", "tall");
    assert.equal(next.find((o) => o.id === "b")!.home?.col, undefined, "a flowing page got frozen");
    noOverlap(boxesOf(next), "on a flowing page");
  });
});

describe("placements saved overlapping", () => {
  test("draw without overlap: the later card moves down", () => {
    // What a page resized before the fix holds on disk. It must draw clean
    // without the operator touching anything.
    const boxes = boxesOf([
      card("timer", "tall", { col: 1, row: 1 }),
      card("side", "s", { col: 3, row: 1 }),
      card("below", "xl", { col: 1, row: 2 }),
    ]);
    assert.deepEqual(at(boxes, "timer"), { id: "timer", col: 1, row: 1, w: 3, h: 4 });
    noOverlap(boxes, "as drawn");
  });

  test("a page that never overlapped draws exactly where it was put", () => {
    const boxes = boxesOf([card("a", "s", { col: 2, row: 4 }), card("b", "m", { col: 1, row: 1 })]);
    assert.deepEqual(at(boxes, "a"), { id: "a", col: 2, row: 4, w: 1, h: 1 });
    assert.deepEqual(at(boxes, "b"), { id: "b", col: 1, row: 1, w: 2, h: 1 });
  });
});

describe("committing a drop", () => {
  test("every card is written, so the page cannot rearrange behind the drop", () => {
    // With the others left flowing, a card could rise into the gap just vacated
    // and the whole page would move for a drag the operator thought was local.
    const cards = [card("a", "s"), card("b", "s"), card("c", "s")];
    const next = placeAt(cards, "c", 1, 3);
    for (const o of next) {
      assert.equal(typeof o.home?.col, "number", `${o.id} was left flowing`);
      assert.equal(typeof o.home?.row, "number", `${o.id} was left flowing`);
    }
    assert.deepEqual([next[2].home?.col, next[2].home?.row], [1, 3]);
  });

  test("a gap below the last card is a legal home", () => {
    // Dropping into empty space is the whole request: "put space between widgets
    // if I want to".
    const cards = [card("a", "s"), card("b", "s")];
    const next = placeAt(cards, "b", 2, 5);
    assert.deepEqual([next[1].home?.col, next[1].home?.row], [2, 5]);
    // And the other card did not chase it down there.
    assert.deepEqual([next[0].home?.col, next[0].home?.row], [1, 1]);
  });

  test("size and visibility survive a move", () => {
    const cards = [{ ...card("a", "l"), home: { size: "l" as const, when: "live" as const } }];
    const next = placeAt(cards, "a", 2, 2);
    assert.equal(next[0].home?.size, "l");
    assert.equal(next[0].home?.when, "live");
  });

  test("dropping a card that is not on the page changes nothing", () => {
    const cards = [card("a", "s")];
    assert.deepEqual(placeAt(cards, "ghost", 1, 1), cards);
  });
});

describe("going back to a packed page", () => {
  test("reset drops the coordinates and keeps everything else", () => {
    const cards = [{ ...card("a", "m", { col: 3, row: 7 }), home: { size: "m" as const, when: "idle" as const, col: 3, row: 7 } }];
    const next = resetPlacement(cards);
    assert.equal(next[0].home?.col, undefined);
    assert.equal(next[0].home?.row, undefined);
    assert.equal(next[0].home?.size, "m");
    assert.equal(next[0].home?.when, "idle");
    // And it flows again.
    assert.deepEqual(at(boxesOf(next), "a"), { id: "a", col: 1, row: 1, w: 2, h: 1 });
  });
});

describe("the drop area", () => {
  test("reaches past the last card, or there is nowhere to drop a gap into", () => {
    const boxes = boxesOf([card("a", "s", { col: 1, row: 1 }), card("b", "l", { col: 2, row: 3 })]);
    // b ends on row 4, so the page must draw at least a couple of rows beyond it.
    assert.ok(rowsNeeded(boxes) >= 6, `${rowsNeeded(boxes)} rows is not past the last card`);
  });
});

describe("a page drawn for reading", () => {
  // The layout that left ~720px blank on a real Home: Needs attention XL in rows
  // 1-2, nothing in rows 3-4, a live-only card in row 5, three Smalls in row 7.
  const layout = (): LayoutObject[] => [
    card("attention", "xl", { col: 1, row: 1 }),
    {
      ...card("live", "m", { col: 1, row: 5 }),
      home: { size: "m", when: "live", col: 1, row: 5 },
    } as LayoutObject,
    card("rec", "s", { col: 1, row: 7 }),
    card("spl", "s", { col: 2, row: 7 }),
    card("screens", "s", { col: 3, row: 7 }),
  ];
  const rowsOf = (boxes: readonly Box[]) => boxes.map((b) => `${b.id}:${b.col}:${b.row}`);

  test("a stray empty row in the layout closes up", () => {
    const all = layout().filter((o) => o.id !== "live");
    assert.deepEqual(rowsOf(boxesForPage(all, false)), [
      "attention:1:1", "rec:1:3", "spl:2:3", "screens:3:3",
    ]);
  });

  test("a card hidden by its when setting gives its rows back", () => {
    // Standby: the live-only card is not in the visible list, so rows 3-6 are
    // all empty and the Smalls sit straight under the XL.
    const standby = visibleCards(layout(), "idle");
    assert.deepEqual(rowsOf(boxesForPage(standby, false)), [
      "attention:1:1", "rec:1:3", "spl:2:3", "screens:3:3",
    ]);
    // During a service the same layout keeps the live card, with the stray
    // rows 3-4 still closed.
    assert.deepEqual(rowsOf(boxesForPage(visibleCards(layout(), "live"), false)), [
      "attention:1:1", "live:1:3", "rec:1:4", "spl:2:4", "screens:3:4",
    ]);
  });

  test("editing keeps the whole grid, empty rows included", () => {
    assert.deepEqual(rowsOf(boxesForPage(layout(), true)), rowsOf(boxesOf(layout())));
  });

  test("a gap beside a card stays where it was placed", () => {
    const beside = [card("a", "s", { col: 1, row: 1 }), card("b", "s", { col: 3, row: 1 })];
    assert.deepEqual(rowsOf(boxesForPage(beside, false)), ["a:1:1", "b:3:1"]);
  });

  test("a tall card keeps every row it spans", () => {
    const spans = [card("big", "l", { col: 1, row: 1 }), card("s", "s", { col: 3, row: 4 })];
    // Rows 1-2 are the Large's, row 3 is empty, row 4 holds the Small.
    assert.deepEqual(rowsOf(boxesForPage(spans, false)), ["big:1:1", "s:3:3"]);
  });
});

describe("Add widget", () => {
  const add = (cards: LayoutObject[], type: string) => addNewCard(cards, type, "s");

  test("a card added after another is removed gets an id no card has", () => {
    // Counting the list handed out home-T-4-3 twice here, and Remove on one removed both.
    let cards = [card("a", "s"), card("b", "s"), card("c", "s")];
    cards = add(cards, "cue-button");
    cards = removeCard(cards, "a");
    cards = add(cards, "cue-button");
    const ids = cards.map((o) => o.id);
    assert.equal(new Set(ids).size, ids.length, `ids repeat: ${ids.join(", ")}`);
    const last = ids.at(-1)!;
    assert.equal(removeCard(cards, last).length, cards.length - 1, "Remove took more than one card");
  });
});

describe("a stored layout with a repeated id", () => {
  test("keeps every card, giving each later copy an id of its own", () => {
    const cards = [card("x", "s"), card("x", "m"), card("x-2", "s"), card("x", "l")];
    assert.deepEqual(withUniqueIds(cards).map((o) => o.id), ["x", "x-3", "x-2", "x-4"]);
  });

  test("is the same array when nothing repeats, so a page that needs no change is not re-saved", () => {
    const cards = [card("x", "s"), card("y", "s")];
    assert.equal(withUniqueIds(cards), cards);
  });
});
