// One walk over an export. parseButtons and parsePages each read the whole document, and the
// two together must read it once: the pages, the control index, each key's look and each
// control's actions are worked out one time per export.
//
// The golden is the parse of three documents (the fixture, a kitchen-sink one that holds every
// shape the walk branches on, and the same with pages as an array), captured before the walk
// was shared. A refactor of the walk must leave it byte for byte: labels feed cue names,
// pairing and the reconcile relabel check.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { findPairs, importedCues, parseButtons, parseExport, parsePages } from "./companion-export.js";
import { companionExportFixture } from "./fixtures/companion-export.js";
import { companionExportWalkArrayFixture, companionExportWalkFixture } from "./fixtures/companion-export-walk.js";

const golden = JSON.parse(readFileSync(new URL("./fixtures/companion-export-walk.golden.json", import.meta.url), "utf8")) as Record<string, unknown>;

/** What the export parsers make of a document, in the shape the golden file holds. */
function parsed(doc: unknown) {
  const buttons = parseButtons(doc);
  return {
    buttons,
    ...parsePages(doc),
    pairs: findPairs(buttons).map((p) => [p.base, p.on.label, p.off.label]),
    cues: [...importedCues(buttons)],
  };
}

describe("the export parse is unchanged by how the walk is shared", () => {
  test("the fixture export", () => assert.deepEqual(JSON.parse(JSON.stringify(parsed(companionExportFixture()))), golden.fixture));
  test("a document holding every shape the walk branches on", () =>
    assert.deepEqual(JSON.parse(JSON.stringify(parsed(companionExportWalkFixture()))), golden.walk));
  test("the same document with its pages in an array", () =>
    assert.deepEqual(JSON.parse(JSON.stringify(parsed(companionExportWalkArrayFixture()))), golden.walkArray));
});

/** `target` with every read of the named keys counted. */
function counted<T extends object>(target: T, keys: readonly string[], reads: Record<string, number>): T {
  return new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === "string" && keys.includes(key)) reads[key] = (reads[key] ?? 0) + 1;
      return Reflect.get(t, key, receiver);
    },
  });
}

describe("the walk is done once per export", () => {
  const cellOf = (doc: Record<string, unknown>) =>
    (doc as { pages: Record<string, { controls: Record<string, Record<string, unknown>> }> }).pages["1"]!.controls["0"]!;

  test("parseExport reads the document's pages as often as one parser does, not as often as two", () => {
    const one: Record<string, number> = {};
    parsePages(counted(companionExportWalkFixture(), ["pages"], one));
    const both: Record<string, number> = {};
    parseExport(counted(companionExportWalkFixture(), ["pages"], both));
    const separate: Record<string, number> = {};
    const doc = counted(companionExportWalkFixture(), ["pages"], separate);
    parseButtons(doc);
    parsePages(doc);
    assert.ok(one.pages && one.pages > 0, "a parser reads the pages");
    assert.equal(both.pages, one.pages, "parseExport walks the pages once");
    assert.equal(separate.pages, 2 * one.pages, "the two parsers on their own walk twice");
  });

  test("a control's actions are read once however many questions ask for them", () => {
    const reads: Record<string, number> = {};
    const doc = companionExportWalkFixture();
    cellOf(doc)["0"] = counted(cellOf(doc)["0"] as object, ["steps"], reads);
    const { buttons, views } = parseExport(doc);
    assert.ok(buttons.length > 0 && views.length > 0);
    assert.equal(reads.steps, 1, "steps read once for the whole export");
  });

  test("a control's look is worked out once: its feedbacks are read for the look and for the evidence, no more", () => {
    const reads: Record<string, number> = {};
    const doc = companionExportWalkFixture();
    cellOf(doc)["0"] = counted(cellOf(doc)["0"] as object, ["feedbacks"], reads);
    parseExport(doc);
    assert.equal(reads.feedbacks, 2, "one read by the look, one by the state-source evidence");
  });

  test("an export edited between two parses is read afresh", () => {
    const doc = companionExportWalkFixture();
    assert.equal(parseButtons(doc)[0]!.label, "Hi there $(custom:x)");
    ((cellOf(doc)["0"] as { style: { layers: { text?: { value: string } }[] } }).style.layers[2]!.text!).value = "Renamed";
    assert.equal(parseButtons(doc)[0]!.label, "Renamed");
  });
});
