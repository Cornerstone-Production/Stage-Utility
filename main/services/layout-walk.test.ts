import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { LayoutObject } from "../types/views.js";
import { mapLayoutObjects, walkLayoutObjects } from "./layout-walk.js";

const o = (id: string, children?: LayoutObject[]): LayoutObject =>
  ({ id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "text" }, ...(children ? { children } : {}) }) as unknown as LayoutObject;

// a, group b (c, group d (e, f)), empty group g
const tree = (): LayoutObject[] => [o("a"), o("b", [o("c"), o("d", [o("e"), o("f")])]), o("g", [])];

describe("walkLayoutObjects", () => {
  test("visits every object at every depth, parent before children", () => {
    const seen: string[] = [];
    walkLayoutObjects(tree(), (x) => seen.push(x.id));
    assert.deepEqual(seen, ["a", "b", "c", "d", "e", "f", "g"]);
  });
});

describe("mapLayoutObjects", () => {
  test("reaches an object nested two groups deep, and rebuilds only the path to it", () => {
    const before = tree();
    const after = mapLayoutObjects(before, (x) => (x.id === "e" ? { ...x, x: 0.5 } : x));
    const e = after[1].children![1].children![0];
    assert.equal(e.x, 0.5);
    assert.notEqual(after, before);
    assert.notEqual(after[1], before[1]);
    assert.notEqual(after[1].children![1], before[1].children![1]);
    // Everything off the path is the very same object.
    assert.equal(after[0], before[0]);
    assert.equal(after[1].children![0], before[1].children![0]);
    assert.equal(after[1].children![1].children![1], before[1].children![1].children![1]);
    assert.equal(after[2], before[2]);
  });

  test("a map that changes nothing hands back the same array", () => {
    const before = tree();
    assert.equal(mapLayoutObjects(before, (x) => x), before);
  });

  test("maps parent before children, and maps the children of what it returned", () => {
    const seen: string[] = [];
    const after = mapLayoutObjects(tree(), (x) => {
      seen.push(x.id);
      return x.id === "b" ? { ...x, children: [o("z")] } : x;
    });
    assert.deepEqual(seen, ["a", "b", "z", "g"]);
    assert.deepEqual(after[1].children!.map((c) => c.id), ["z"]);
  });
});
