import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { LayoutObject } from "../types/views.js";
import { uid } from "../../renderer/lib/uid.js";
import { cloneWithFreshIds, mapLayoutObjects, walkLayoutObjects } from "./layout-walk.js";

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

describe("cloneWithFreshIds", () => {
  const styled = (): LayoutObject => {
    const g = tree()[1];
    g.style = { color: "#fff" };
    g.children![1].children![0].style = { color: "#000" };
    return g;
  };

  test("mints a new id at every depth and shares nothing with the source", () => {
    const src = styled();
    let n = 0;
    const copy = cloneWithFreshIds(src, () => `new-${n++}`);
    const ids: string[] = [];
    walkLayoutObjects([copy], (x) => ids.push(x.id));
    assert.deepEqual(ids, ["new-0", "new-1", "new-2", "new-3", "new-4"]);
    assert.notEqual(copy.style, src.style);
    assert.notEqual(copy.children![1].children![0].style, src.children![1].children![0].style);
    assert.notEqual(copy.children![1].children![0].config, src.children![1].children![0].config);
    assert.notEqual(copy.children![1].children, src.children![1].children);
  });

  test("the editor's own uid mints ids that carry nothing of the source id, however many times a copy is copied", () => {
    // The editor passes `uid` as the mint. `uid(prefix)` reads its argument as a prefix, so
    // handing it the old id made every copy's id the old one plus a uuid: 37 characters more
    // per generation, saved to views.json.
    let copy = styled();
    for (let generation = 0; generation < 3; generation++) {
      copy = cloneWithFreshIds(copy, uid);
      const ids: string[] = [];
      walkLayoutObjects([copy], (x) => ids.push(x.id));
      for (const id of ids) assert.match(id, /^id-[0-9a-f-]{36}$/, `generation ${generation + 1}`);
    }
  });
});
