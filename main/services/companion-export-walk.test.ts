// Characterisation of the export parse: what parseButtons and parsePages make of a document.
//
// The golden is the parse of three documents (the fixture, a kitchen-sink one that holds every
// shape the walk branches on, and the same with pages as an array), captured before the walk
// was shared. A refactor of the walk must leave it byte for byte: labels feed cue names,
// pairing and the reconcile relabel check.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { findPairs, importedCues, parseButtons, parsePages } from "./companion-export.js";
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
