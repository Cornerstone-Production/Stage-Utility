// Pins normalizePcoPersonId and isPcoPersonId. Ids are invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isPcoPersonId, normalizePcoPersonId } from "./pco-person-id.js";

describe("normalizePcoPersonId", () => {
  it("reduces the AC form, a pasted URL and stray spaces to the bare number", () => {
    assert.equal(normalizePcoPersonId("100000001"), "100000001");
    assert.equal(normalizePcoPersonId("  100000001 "), "100000001");
    assert.equal(normalizePcoPersonId("AC100000001"), "100000001");
    assert.equal(normalizePcoPersonId("ac100000001"), "100000001");
    assert.equal(normalizePcoPersonId("https://services.planningcenteronline.com/people/AC100000001"), "100000001");
    assert.equal(normalizePcoPersonId("https://people.example/people/100000001/edit"), "100000001");
  });

  it("returns anything else trimmed", () => {
    assert.equal(normalizePcoPersonId("  Jane Doe "), "Jane Doe");
    assert.equal(normalizePcoPersonId("AC12x"), "AC12x");
    assert.equal(normalizePcoPersonId(""), "");
  });

  it("reads a value that is not text as no id, rather than throwing", () => {
    // A stored personId of 5 threw `raw.trim is not a function` inside every
    // resolve, StageController.init's included.
    for (const v of [5, null, undefined, {}, ["1"]]) assert.equal(normalizePcoPersonId(v), "");
  });
});

describe("isPcoPersonId", () => {
  it("accepts digits only", () => {
    assert.equal(isPcoPersonId("100000001"), true);
    assert.equal(isPcoPersonId(""), false);
    assert.equal(isPcoPersonId("AC1"), false);
    assert.equal(isPcoPersonId("1 2"), false);
  });
});
