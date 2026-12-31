// A property set for a test is put back to what it was, in whatever order several are put back.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { endsWith, setProperty } from "./layered-property.js";

const read = (o: object, name: string): unknown => (o as Record<string, unknown>)[name];

describe("setProperty", () => {
  test("puts back a property that was there, as it was", () => {
    const o = {};
    Object.defineProperty(o, "x", { value: 1, writable: false, configurable: true, enumerable: false });
    const before = Object.getOwnPropertyDescriptor(o, "x");
    const put = setProperty(o, "x", { value: 2, configurable: true });
    assert.equal(read(o, "x"), 2);
    put();
    assert.deepEqual(Object.getOwnPropertyDescriptor(o, "x"), before);
  });

  test("takes away what it added, and takes away a property that was there when given none", () => {
    const o: Record<string, unknown> = { y: 1 };
    const putBack = setProperty(o, "z", { value: 1, configurable: true });
    const putAway = setProperty(o, "y", undefined);
    assert.deepEqual([read(o, "z"), "y" in o], [1, false]);
    putBack();
    putAway();
    assert.deepEqual(Object.keys(o), ["y"]);
    assert.equal(read(o, "y"), 1);
  });

  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0], [0, 2, 1], [2, 0, 1]]) {
    test(`three layers put back in the order ${order.join(",")} end as the original, and each shows the top one until it goes`, () => {
      const o = { v: "original" };
      const puts = [1, 2, 3].map((n) => setProperty(o, "v", { value: `layer ${n}`, configurable: true, writable: true }));
      assert.equal(o.v, "layer 3");
      const gone = new Set<number>();
      for (const i of order) {
        puts[i]();
        puts[i]();
        gone.add(i);
        const top = [2, 1, 0].find((n) => !gone.has(n));
        assert.equal(o.v, top === undefined ? "original" : `layer ${top + 1}`, `after ${[...gone].join(",")}`);
      }
      assert.equal(o.v, "original");
    });
  }
});

describe("endsWith", () => {
  test("runs the function when a test's context ends, and refuses a file's or a describe's, which no test ends", () => {
    const ran: string[] = [];
    endsWith({ name: "a test", after: (fn: () => void) => fn() } as never, "x", () => ran.push("ran"));
    assert.deepEqual(ran, ["ran"]);
    assert.throws(() => endsWith({ name: "<root>", after() {} } as never, "stubSizes", () => {}), /stubSizes was handed the context of a file or a describe/);
    assert.throws(() => endsWith({ name: "a suite" } as never, "stubSizes", () => {}), /no one test ends/);
  });
});
