// One definition of "one line": a name an operator types, a path a setting names,
// a device label. Both halves are pinned here, so a copy that knows only one of
// them (a line separator, or a text-direction override) cannot come back.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fitOneLine, isNameList, isOneLine, UNSAFE_TEXT } from "./is-record.js";

const LINE_BREAKS = ["a\nb", "a\rb", "a\u0000b", "a\u007fb", "a\u0085b", "a b", "a b"];
const DIRECTION = ["a‎b", "a‏b", "a‪b", "a‮b", "a⁦b", "a⁩b"];

describe("one line", () => {
  it("refuses a line break, a control character or a line separator", () => {
    for (const s of LINE_BREAKS) {
      assert.equal(isOneLine(s, 100), false, JSON.stringify(s));
      assert.equal(UNSAFE_TEXT.test(s), true, JSON.stringify(s));
    }
  });

  it("refuses a text-direction mark, override or isolate", () => {
    for (const s of DIRECTION) {
      assert.equal(isOneLine(s, 100), false, JSON.stringify(s));
      assert.equal(UNSAFE_TEXT.test(s), true, JSON.stringify(s));
    }
  });

  it("keeps ordinary text, accents and emoji, up to the bound", () => {
    for (const s of ["Main Hall", "Café — Sanctuary", "Stage 2 ✓", "x".repeat(100)]) assert.equal(isOneLine(s, 100), true, s);
    assert.equal(isOneLine("x".repeat(101), 100), false);
    assert.equal(isOneLine(7, 100), false);
  });

  it("a name list holds every new name to the same rule", () => {
    assert.equal(isNameList(["ok", "a‮b"], 10, 100), false);
    assert.equal(isNameList(["ok", "a b"], 10, 100), false);
    assert.equal(isNameList(["ok", "a‮b"], 10, 100, ["a‮b"]), true);
  });

  it("fits multi-line, control, text-direction and over-long strings to one line", () => {
    assert.equal(fitOneLine("Main\nHall\u202e  2", 20), "Main Hall 2");
    assert.equal(fitOneLine(`${"x".repeat(79)} y`, 80), "x".repeat(79));
    assert.equal(fitOneLine("\n\t\u202e", 80), "");
  });
});
