// Whether a number format shows a date. The patterns are read-excel-file's, so how they read
// ordinary formats is checked against that library through the importer (patch-xlsx.test.ts);
// this file holds what is the port's own: the 255-character cap Excel puts on a format code.
// Past it a format is not a date and never reaches the patterns, one of which is quadratic over
// a run of unclosed `[` (60,000 of them took 1.6 s with the cap removed).

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isDateFormat, isDateTemplate } from "./xlsx-date-format.js";

/** A date format padded with spaces, which the patterns read as separators, to `length` characters. */
const paddedDate = (length: number) => "yyyy-mm-dd".padEnd(length, " ");

describe("isDateTemplate", () => {
  it("reads custom date formats as dates, and others not", () => {
    for (const t of ["yyyy-mm-dd", "d mmm yyyy", "[$-409]mmmm d, yyyy;@", "h:mm AM/PM", "[h]:mm:ss"]) assert.equal(isDateTemplate(t), true, t);
    for (const t of ["0.00", "#,##0", "@", '"Ch "0', "[Red]0"]) assert.equal(isDateTemplate(t), false, t);
  });

  it("reads a format code up to Excel's 255 characters, and none longer, so a long one never reaches the patterns", () => {
    assert.equal(isDateTemplate(paddedDate(255)), true);
    assert.equal(isDateTemplate(paddedDate(256)), false);
    assert.equal(isDateTemplate(paddedDate(60_000)), false);
  });
});

describe("isDateFormat", () => {
  it("reads built-in date ids without a code, and remembers each custom format's answer by id", () => {
    const cache = new Map<number, boolean>();
    assert.equal(isDateFormat({ id: 14 }, cache), true);
    assert.equal(isDateFormat({ id: 2 }, cache), false);
    assert.equal(isDateFormat({ id: 164, template: paddedDate(256) }, cache), false);
    assert.deepEqual([...cache], [[164, false]]);
  });
});
