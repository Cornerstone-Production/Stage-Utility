// What a restore tells the operator about the views it left out whole: one
// sentence however many there are. A sentence per view, joined, was an
// unreadable block on a toast for five. Every id and name is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("su-views-left-out-");
const { restoreViews } = await import("./views-store.js");

const unknownKind = (n: number) => ({ id: `v-odd${n}`, name: `Wall ${n}`, kind: "wall", createdAt: "" });

/** The sentences restoreViews hands to leaveOut for `views`. */
function leftOut(views: unknown[]): string[] {
  const said: string[] = [];
  restoreViews(views, () => {}, (sentence) => said.push(sentence));
  return said;
}

describe("the views a restore leaves out, in one sentence", () => {
  it("says nothing when every view lands", () => {
    assert.deepEqual(leftOut([{ id: "v-1", name: "Main", kind: "custom", createdAt: "" }]), []);
  });

  it("names one view with its own reason", () => {
    assert.deepEqual(leftOut([unknownKind(1)]), [
      `Left out view "Wall 1": this version does not know its kind. It is still in the backup file.`,
    ]);
  });

  it("names two of a kind this version does not know in one sentence", () => {
    assert.deepEqual(leftOut([unknownKind(1), unknownKind(2)]), [
      `Left out 2 views this version does not know: "Wall 1", "Wall 2". They are still in the backup file.`,
    ]);
  });

  it("names all five when there are five", () => {
    assert.deepEqual(leftOut([1, 2, 3, 4, 5].map(unknownKind)), [
      `Left out 5 views this version does not know: "Wall 1", "Wall 2", "Wall 3", "Wall 4", "Wall 5". They are still in the backup file.`,
    ]);
  });

  it("names the first five and counts the rest", () => {
    assert.deepEqual(leftOut([1, 2, 3, 4, 5, 6].map(unknownKind)), [
      `Left out 6 views this version does not know: "Wall 1", "Wall 2", "Wall 3", "Wall 4", "Wall 5" and 1 more. They are still in the backup file.`,
    ]);
    assert.deepEqual(leftOut([1, 2, 3, 4, 5, 6, 7].map(unknownKind)), [
      `Left out 7 views this version does not know: "Wall 1", "Wall 2", "Wall 3", "Wall 4", "Wall 5" and 2 more. They are still in the backup file.`,
    ]);
  });

  it("says 'cannot use' when the reasons differ, which stays true of each", () => {
    // The second "v-main" is an id twice; the first lands.
    const views = [
      { id: "v-main", name: "Main", kind: "custom", createdAt: "" },
      { id: "v-main", name: "Copy", kind: "custom", createdAt: "" },
      unknownKind(1),
    ];
    assert.deepEqual(leftOut(views), [
      `Left out 2 views this version cannot use: "Copy", "Wall 1". They are still in the backup file.`,
    ]);
  });

  it("one view left out for another reason keeps that reason", () => {
    const views = [
      { id: "v-main", name: "Main", kind: "custom", createdAt: "" },
      { id: "v-main", name: "Copy", kind: "custom", createdAt: "" },
    ];
    assert.deepEqual(leftOut(views), [
      `Left out view "Copy": another view in the backup has the same id. It is still in the backup file.`,
    ]);
  });
});
