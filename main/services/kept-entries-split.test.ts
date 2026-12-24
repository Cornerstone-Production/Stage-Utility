// keepUnreadableEntries' split, since EntryProblem also takes an entry's place and
// its list (messaging.json's rules read an entry against those before it), is the
// same split for a store whose problem reads the entry alone, which is every other
// store that keeps entries aside. The oracle below is the split as it was before
// that change, copied whole: one pass calling `problem(entry)` for the kept
// entries, a second for what is served.
//
// Run with the real problems of three stores, each through the helper its store
// calls: OSC, RossTalk and wireless targets (storedTargetProblem, through
// keepUnreadableEntries), the layout libraries (libraryProblem, the same), and
// settings.json's screens (screenProblem, through keepUnreadableEntriesIn). Every
// id and name is invented.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("kept-entries-split-");

const { keepUnreadableEntries, keepUnreadableEntriesIn } = await import("./data-store.js");
const { storedTargetProblem } = await import("./target-list.js");
const { libraryProblem } = await import("./restore-check.js");
const { screenProblem } = await import("./settings-restore-check.js");

type OneArg = (entry: unknown) => string | null;

/** The split before the change, as it was written. */
function splitBefore(parsed: unknown[], problem: OneArg): { value: unknown[]; kept: unknown } {
  const kept = parsed.flatMap((entry, at) => {
    const why = problem(entry);
    return why === null ? [] : [{ at, entry, why }];
  });
  const value = parsed.filter((entry) => problem(entry) === null);
  return kept.length === 0 ? { value: parsed, kept: undefined } : { value, kept: kept.map(({ at, entry }) => ({ at, entry })) };
}

/** A list mixing what reads with what does not, the leak guard's shapes among them. */
const MIXED: unknown[] = [
  { id: "t-1", name: "Lectern", config: { host: "a.example.com" } },
  "junk",
  null,
  { note: "no id" },
  { id: "t-2", name: 5, config: "x" },
  { id: { k: 1 }, name: { k: 1 } },
  7,
  [],
  { id: "t-3", config: {} },
  { id: "t-4" },
  {},
];

const PROBLEMS: [string, OneArg][] = [
  ["storedTargetProblem", storedTargetProblem],
  ["libraryProblem", libraryProblem],
  ["screenProblem", screenProblem],
];

describe("the split of a mixed list is the split it was", () => {
  for (const [name, problem] of PROBLEMS) {
    test(`${name}, through keepUnreadableEntries`, () => {
      for (const list of [MIXED, MIXED.slice(0, 1), MIXED.slice(1, 2), [], [...MIXED].reverse()]) {
        const after = keepUnreadableEntries<unknown>("t.json", "test", problem).split(structuredClone(list));
        assert.deepEqual(after, splitBefore(structuredClone(list), problem));
      }
    });
  }

  test("screenProblem, through keepUnreadableEntriesIn as settings.json holds it", () => {
    const file = { appName: "Guard", outputs: MIXED };
    const after = keepUnreadableEntriesIn<typeof file>("settings.json", "test", { outputs: screenProblem }).split(structuredClone(file));
    const before = splitBefore(structuredClone(MIXED), screenProblem);
    assert.deepEqual(after, { value: { ...file, outputs: before.value }, kept: { outputs: before.kept } });
  });

  test("and joining what it kept puts the list back as it was", () => {
    for (const [, problem] of PROBLEMS) {
      const keep = keepUnreadableEntries<unknown>("t.json", "test", problem);
      const { value, kept } = keep.split(structuredClone(MIXED));
      assert.deepEqual(kept === undefined ? value : keep.join(value, kept), MIXED);
    }
  });
});
