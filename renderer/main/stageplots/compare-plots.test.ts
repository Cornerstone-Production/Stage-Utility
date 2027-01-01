// What differs between two versions of a plot, and the sentence asked before one replaces the
// other. Every name below is invented. This is a public repository.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PlotItem } from "@main/types/stageplots";

import { differLine, differingIds, replacesLine } from "./compare-plots.js";

const item = (id: string, over: Partial<PlotItem> = {}): PlotItem => ({ id, type: "box", x: 100, y: 100, w: 80, h: 60, rotation: 0, label: id, color: null, notes: "", inputs: [], ...over });
const ids = (a: PlotItem[], b: PlotItem[]) => [...differingIds(a, b)].sort();

describe("which items differ", () => {
  test("one added, one removed and one changed, in either list, and never one that is the same", () => {
    const mine = [item("Drums"), item("Keys"), item("Bass")];
    const saved = [item("Drums", { x: 300 }), item("Bass"), item("Vocal")];
    assert.deepEqual(ids(mine, saved), ["Drums", "Keys", "Vocal"]);
    assert.deepEqual(ids(saved, mine), ["Drums", "Keys", "Vocal"]);
  });

  test("each thing a tap or the drawing shows counts", () => {
    for (const over of [{ x: 1 }, { y: 1 }, { w: 90 }, { h: 90 }, { rotation: 5 }, { label: "Kit" }, { color: "#e54d2e" }, { notes: "Low" }, { inputs: ["Kick"] }]) {
      assert.deepEqual(ids([item("Drums")], [item("Drums", over)]), ["Drums"], JSON.stringify(over));
    }
  });

  test("another order, another order of fields, or a link that shows the same name and colour is no difference", () => {
    const point = (deviceId: string) => item("SB-1", { type: "conn", patchLink: { sheetId: "s", deviceId, lastName: deviceId, lastColor: null } });
    const { id, ...rest } = item("Bass");
    assert.deepEqual(ids([item("Drums"), item("Bass"), point("one")], [point("two"), { ...rest, id }, item("Drums")]), []);
  });

  test("the line over the plot", () => {
    assert.equal(differLine(4), "4 items differ. The ones on this plot are outlined.");
    assert.equal(differLine(1), "1 item differs. If it is on this plot, it is outlined.");
    assert.equal(differLine(0), "The same items, in a different order or with different links.");
  });
});

describe("what saving over the plot replaces", () => {
  const base = [item("Drums"), item("Guitar"), item("Keys"), item("Bass")];
  const line = (saved: PlotItem[], over: Partial<Parameters<typeof replacesLine>[0]> = {}) => replacesLine({ when: "at 9:12 AM", base, mine: base, saved, ...over });
  const at = (id: string) => item(id, { x: 300 });

  test("names what that save moved", () => {
    assert.equal(line([at("Drums"), at("Guitar"), item("Keys"), item("Bass")]), "It replaces the plot saved at 9:12 AM, including Drums and Guitar, which that save moved.");
  });

  test("says each thing it did in turn", () => {
    assert.equal(line([at("Drums"), at("Guitar"), item("Keys"), item("Bass"), item("Vocal 3")]), "It replaces the plot saved at 9:12 AM, including Drums and Guitar, which that save moved, and Vocal 3, which it added.");
    assert.equal(
      line([at("Drums"), item("Guitar", { x: 300, color: "#e54d2e" }), item("Bass"), item("Vocal 3")]),
      "It replaces the plot saved at 9:12 AM, including Drums, which that save moved, Guitar, which it changed, Vocal 3, which it added, and Keys, which it removed.",
    );
  });

  test("a cable whose points went elsewhere moved; one that turned dashed changed", () => {
    const cable = (over: Partial<PlotItem> = {}) => item("Snake", { type: "cable", points: [[0, 0], [10, 10]], dashed: false, ...over });
    assert.match(line([cable({ x: 5, w: 90, points: [[5, 0], [95, 10]] })], { base: [cable()] }), /Snake, which that save moved\.$/);
    assert.match(line([cable({ dashed: true })], { base: [cable()] }), /Snake, which that save changed\.$/);
  });

  test("names an item with no label by what it is", () => {
    const bare = [item("i-1", { label: "", type: "symbol", symbol: "amp" }), item("i-2", { label: " ", type: "text", textKind: "callout" }), item("i-3", { label: "" })];
    assert.equal(line([...base, ...bare]), "It replaces the plot saved at 9:12 AM, including an amp, a callout and a box, which that save added.");
  });

  test("names five at most, across what it did, and counts the rest", () => {
    const added = ["A", "B", "C", "D", "E", "F"].map((n) => item(n));
    assert.equal(line([at("Drums"), item("Guitar"), item("Keys"), item("Bass"), ...added]), "It replaces the plot saved at 9:12 AM, including Drums, which that save moved, A, B, C and D, which it added, and 2 more items.");
    assert.match(line([...base, ...added]), /including A, B, C, D and E, which that save added, and 1 more item\.$/);
  });

  test("with what came before that save unknown, names what is different", () => {
    assert.equal(line([at("Drums"), at("Guitar"), at("Keys"), item("Bass")], { base: null }), "It replaces the plot saved at 9:12 AM. Drums, Guitar and Keys are different there.");
    assert.equal(line([at("Drums"), item("Guitar"), item("Keys"), item("Bass")], { base: null }), "It replaces the plot saved at 9:12 AM. Drums is different there.");
    assert.equal(line([], { base: null, mine: "ABCDEFGH".split("").map((n) => item(n)) }), "It replaces the plot saved at 9:12 AM. A, B, C, D, E and 3 more items are different there.");
  });

  test("with nothing to name, or no time, says no more than it knows", () => {
    assert.equal(line([...base].reverse()), "It replaces the plot saved at 9:12 AM.");
    assert.equal(line([...base].reverse(), { base: null }), "It replaces the plot saved at 9:12 AM.");
    assert.equal(line([at("Drums"), item("Guitar"), item("Keys"), item("Bass")], { when: null }), "It replaces the saved plot, including Drums, which that save moved.");
  });
});
