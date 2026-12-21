// Each field rule against the edge of what it takes: the last value in, the first
// value out. A rule loosened by one character, or one name, fails here.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPcoId, isWireId, isWireKey, oneLine, oneOf, optionalOneLine } from "./field-rules.js";
import { Refused } from "./refused.js";

function table(rule: (v: unknown) => boolean, takes: unknown[], refuses: unknown[]): void {
  for (const v of takes) it(`takes ${JSON.stringify(v)}`, () => assert.equal(rule(v), true));
  for (const v of refuses) it(`refuses ${JSON.stringify(v)}`, () => assert.equal(rule(v), false));
}

const refusedWith = (message: string) => (err: unknown) => err instanceof Refused && err.status === 400 && err.message === message;

describe("isPcoId", () => {
  table(isPcoId, ["1", "9".repeat(20)], ["", "9".repeat(21), "12a", "1_2", "-1", " 1", "1\n", 1, null, undefined]);
});

describe("isWireId", () => {
  table(isWireId, ["a", "A-z_0", "x".repeat(64), "__proto__"], ["", "x".repeat(65), "a b", "a.b", "a/b", "a\n", "é", 5, null]);
});

describe("isWireKey", () => {
  table(isWireKey, ["a", "x".repeat(64), "proto"], ["__proto__", "constructor", "prototype", "x".repeat(65), "", 5]);
});

describe("oneLine", () => {
  table((v) => oneLine(v, "x", 4) === v, ["", "abcd", "a b ", " a"], []);
  for (const v of ["abcde", "a\nb", "a\rb", "a\tb", "a ", "a‮b", "a⁦", "a\u0085", 5, null, undefined]) {
    it(`refuses ${JSON.stringify(v)} naming the field`, () => {
      assert.throws(() => oneLine(v, "body.name", 4), refusedWith("body.name must be one line of at most 4 characters"));
    });
  }
});

describe("optionalOneLine", () => {
  it("takes an absent value as absent", () => assert.equal(optionalOneLine(undefined, "x", 4), undefined));
  it("holds a present value to oneLine", () => {
    assert.equal(optionalOneLine("abcd", "x", 4), "abcd");
    assert.throws(() => optionalOneLine(null, "body.label", 4), refusedWith("body.label must be one line of at most 4 characters"));
  });
});

describe("oneOf", () => {
  const MODES = ["skip", "merge"] as const;
  table((v) => oneOf(v, "mode", MODES) === v, ["skip", "merge"], []);
  for (const v of ["Skip", "merge ", "", "skip, merge", 1, null, undefined, "toString"]) {
    it(`refuses ${JSON.stringify(v)}, listing what it takes`, () => {
      assert.throws(() => oneOf(v, "mode", MODES), refusedWith("mode must be one of skip, merge"));
    });
  }
});
