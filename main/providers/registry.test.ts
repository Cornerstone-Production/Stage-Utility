// registry.test.ts — the wireless provider table: which ids exist, in the order
// the dropdown shows them, which build a driver, and what an unknown id gets.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { providerRegistry } from "./registry.js";

// id, then the driver class it builds. One per line, in dropdown order.
const TABLE: [string, string][] = [
  ["none", "NoneProvider"],
  ["shure-axient", "ShureAxient"],
  ["shure-psm", "ShurePsm"],
  ["shure-ulxd", "ShureUlxd"],
  ["shure-charger", "ShureCharger"],
  ["sennheiser-ewg4", "SennheiserEwG4"],
  ["sennheiser-ewdx", "SennheiserEwDx"],
  ["sennheiser-spectera", "SennheiserSpectera"],
];

describe("providerRegistry", () => {
  test("descriptors are the table, in order", () => {
    assert.deepEqual(providerRegistry.getDescriptors().map((d) => d.id), TABLE.map(([id]) => id));
  });

  test("every id has a driver of its own class and a descriptor that names it", () => {
    for (const [id, cls] of TABLE) {
      assert.equal(providerRegistry.hasDriver(id), true, id);
      assert.equal(providerRegistry.createProvider(id)?.constructor.name, cls, id);
      assert.equal(providerRegistry.getDescriptor(id)?.id, id);
      assert.equal(providerRegistry.getDescriptor(id)?.docs, "wireless");
    }
  });

  test("each call builds a new instance", () => {
    assert.notEqual(providerRegistry.createProvider("shure-ulxd"), providerRegistry.createProvider("shure-ulxd"));
  });

  test("an unknown id has no driver, no provider and no descriptor", () => {
    for (const id of ["", "nope", "__proto__", "constructor"]) {
      assert.equal(providerRegistry.hasDriver(id), false, id);
      assert.equal(providerRegistry.createProvider(id), null, id);
      assert.equal(providerRegistry.getDescriptor(id), null, id);
    }
  });
});
