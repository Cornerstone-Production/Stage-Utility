import assert from "node:assert/strict";
import { test } from "node:test";

import type { LayoutDTO, LayoutObject } from "../types/stage.js";
import { cloneLayoutWithMap } from "./layout-clone.js";
import { walkLayoutObjects } from "./layout-walk.js";

const o = (id: string, children?: LayoutObject[]): LayoutObject =>
  ({ id, x: 0, y: 0, w: 1, h: 1, z: 0, style: {}, config: { type: "text" }, ...(children ? { children } : {}) }) as unknown as LayoutObject;

test("cloneLayoutWithMap maps every source id, at every depth, to its copy's id", () => {
  const src = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [o("a", [o("b", [o("c")])]), o("d")] } as unknown as LayoutDTO;
  const { layout, idMap } = cloneLayoutWithMap(src);
  assert.deepEqual([...idMap.keys()], ["a", "b", "c", "d"]);
  const copies: string[] = [];
  walkLayoutObjects(layout.objects, (x) => copies.push(x.id));
  assert.deepEqual([...idMap.values()], copies);
  assert.equal(new Set([...copies, "a", "b", "c", "d"]).size, 8);
  assert.equal(layout.objects[0].children![0].children![0].id, idMap.get("c"));
});
