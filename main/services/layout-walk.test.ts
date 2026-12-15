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

describe("an entry that is not a layout object (a hand-edited or restored file)", () => {
  // `null`, or an object whose config is null: every walker callback reads
  // `o.config.type`, and one doing it on such an entry made every boot exit.
  const junk = (): LayoutObject[] =>
    [o("a"), null, { id: "x", config: null }, o("b", [null, { id: "y", config: null }, o("c")] as unknown as LayoutObject[])] as unknown as LayoutObject[];

  test("walkLayoutObjects visits only the objects", () => {
    const seen: string[] = [];
    walkLayoutObjects(junk(), (x) => seen.push(`${x.id}:${x.config.type}`));
    assert.deepEqual(seen, ["a:text", "b:text", "c:text"]);
  });

  test("mapLayoutObjects maps only the objects, and keeps the rest where they were", () => {
    const src = junk();
    const out = mapLayoutObjects(src, (x) => ({ ...x, config: { ...x.config, type: "mapped" } }) as unknown as LayoutObject);
    assert.equal(out[1], null);
    assert.deepEqual(out[2], { id: "x", config: null });
    assert.equal((out[3]!.children as unknown[])[0], null);
    assert.equal(out[3]!.children![2]!.config.type as string, "mapped");
  });

  test("cloneWithFreshIds copies them as they are", () => {
    const copy = cloneWithFreshIds(o("b", [null, { id: "y", config: null }, o("c")] as unknown as LayoutObject[]), () => "new");
    assert.equal((copy.children as unknown[])[0], null);
    assert.deepEqual(copy.children![1], { id: "y", config: null });
    assert.equal(copy.children![2]!.id, "new");
  });
});

describe("what a route takes is what a walker visits", () => {
  // Two predicates once judged this: the route's took `config: []` as no
  // config and the walkers' took it as one. Every shape is checked both ways.
  const layout = (objects: unknown[]) => ({ version: 1, canvas: { width: 1920, height: 1080 }, objects });
  const SHAPES: [string, unknown][] = [
    ["a config record", { id: "a", config: { type: "text" } }],
    ["config: []", { id: "a", config: [] }],
    ["config: null", { id: "a", config: null }],
    ["no config", { id: "a" }],
    ["a list", [{ config: {} }]],
    ["null", null],
  ];
  // Agreement alone stays green if both sides take `config: []`: say what each does.
  test("config: [] is neither walked nor taken by a route", async () => {
    const { isLayoutBody } = await import("../types/views.js");
    const visited: unknown[] = [];
    walkLayoutObjects([{ id: "a", config: [] }] as never, (x) => void visited.push(x));
    assert.deepEqual(visited, []);
    assert.equal(isLayoutBody(layout([{ id: "a", config: [] }])), false);
  });

  for (const [what, o] of SHAPES) {
    test(what, async () => {
      const { isLayoutBody } = await import("../types/views.js");
      const visited: unknown[] = [];
      walkLayoutObjects([o] as never, (x) => void visited.push(x));
      assert.equal(isLayoutBody(layout([o])), visited.length === 1);
    });
  }
});
