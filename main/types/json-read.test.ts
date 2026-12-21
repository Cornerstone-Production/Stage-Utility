// json-read.test.ts — the readers the integrations share, one table each. Each
// row is a value some box or feed has sent; the readers differ on purpose, so
// the table is the contract. json-read-callers.test.ts pins the same readers
// through the files that use them.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { arr, asRecord, num, numLoose, numParsed, rec, str, strFilled, strNonBlank } from "./json-read.js";

const ODD = [undefined, null, 0, "", " ", "7", "7abc", "abc", true, Number.NaN, Infinity, [], {}];

function table(reader: (v: unknown) => unknown): unknown[] {
  return ODD.map(reader);
}

describe("strings", () => {
  test("str keeps any string", () => {
    assert.deepEqual(table(str), [null, null, null, "", " ", "7", "7abc", "abc", null, null, null, null, null]);
  });
  test("strFilled drops only the empty string", () => {
    assert.deepEqual(table(strFilled), [null, null, null, null, " ", "7", "7abc", "abc", null, null, null, null, null]);
  });
  test("strNonBlank drops blank strings and returns the rest as given", () => {
    assert.deepEqual(table(strNonBlank), [null, null, null, null, null, "7", "7abc", "abc", null, null, null, null, null]);
    assert.equal(strNonBlank(" x "), " x ");
  });
});

describe("numbers", () => {
  test("num is a finite number and nothing else", () => {
    assert.deepEqual(table(num), [null, null, 0, null, null, null, null, null, null, null, null, null, null]);
  });
  test("numLoose also takes a string that is wholly a number", () => {
    assert.deepEqual(table(numLoose), [null, null, 0, null, null, 7, null, null, null, null, null, null, null]);
    assert.equal(numLoose(" 3 "), 3);
    assert.equal(numLoose("1e2"), 100);
    assert.equal(numLoose("Infinity"), null);
  });
  test("numParsed also takes a string that starts with a number", () => {
    assert.deepEqual(table(numParsed), [null, null, 0, null, null, 7, 7, null, null, null, null, null, null]);
    assert.equal(numParsed("80%"), 80);
    assert.equal(numParsed("7.5"), 7.5);
    assert.equal(numParsed("Infinity"), null);
  });
});

describe("objects and arrays", () => {
  test("asRecord is an object, not an array and not null", () => {
    const o = { a: 1 };
    assert.equal(asRecord(o), o);
    for (const v of [undefined, null, 0, "", [], [1], true]) assert.equal(asRecord(v), null);
  });
  test("rec is the same, with an empty object where asRecord has null", () => {
    const o = { a: 1 };
    assert.equal(rec(o), o);
    for (const v of [undefined, null, 0, "", [], true]) assert.deepEqual(rec(v), {});
  });
  test("arr is an array or an empty one", () => {
    const a = [1];
    assert.equal(arr(a), a);
    for (const v of [undefined, null, {}, "ab", 3]) assert.deepEqual(arr(v), []);
  });
});
