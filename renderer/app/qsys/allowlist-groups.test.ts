// allowlist-groups.ts: the grouping, search and edit-tracking behind the manage page's allowlist.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import type { AllowEntry } from "@main/types/qsys";
import { editedKeys, groupEntries, matchRuns, needleOf, parseOpen, viewOf } from "./allowlist-groups.js";

const e = (component: string, control: string, extra: Partial<AllowEntry> = {}): AllowEntry => ({ component, control, label: "", min: null, max: null, confirm: "none", ...extra });
const types = new Map([["Mix_A", "mixer"], ["Gain_1", "gain"]]);

describe("groupEntries", () => {
  test("groups sort by Code Name in natural order, and so do the controls in a group", () => {
    const groups = groupEntries(
      [e("Interface_11", "a"), e("Interface_2", "z"), e("Interface_2", "output.10"), e("Interface_2", "output.9"), e("interface_1", "x")],
      new Map(),
    );
    assert.deepEqual(groups.map((g) => g.component), ["interface_1", "Interface_2", "Interface_11"]);
    assert.deepEqual(groups[1]!.items.map((i) => i.entry.control), ["output.9", "output.10", "z"]);
  });

  test("a group's type is the plain word for the Core's type, and null when the catalog lacks the component", () => {
    const groups = groupEntries([e("Mix_A", "g"), e("Gain_1", "g"), e("Gone", "g")], types);
    assert.deepEqual(groups.map((g) => [g.component, g.type]), [["Gain_1", "Gain"], ["Gone", null], ["Mix_A", "Mixer"]]);
  });

  test("the stored array is left as it was", () => {
    const list = [e("B", "2"), e("A", "1")];
    groupEntries(list, new Map());
    assert.deepEqual(list.map((x) => x.component), ["B", "A"]);
  });
});

describe("viewOf", () => {
  const [mix] = groupEntries([e("Mix_A", "input.1.gain"), e("Mix_A", "input.1.mute"), e("Mix_A", "output.1.gain")], types);
  test("no search shows every control", () => {
    assert.equal(viewOf(mix!, "")!.items.length, 3);
    assert.equal(viewOf(mix!, "")!.partial, false);
  });
  test("a Code Name or type hit shows every control, case-blind", () => {
    assert.equal(viewOf(mix!, needleOf("  MIX_a "))!.items.length, 3);
    assert.equal(viewOf(mix!, needleOf("mixer"))!.partial, false);
  });
  test("a control-only hit shows just those controls and says partial", () => {
    const v = viewOf(mix!, "mute")!;
    assert.deepEqual(v.items.map((i) => i.entry.control), ["input.1.mute"]);
    assert.equal(v.partial, true);
  });
  test("a control-only hit on every control is not partial", () => {
    assert.equal(viewOf(mix!, "1.")!.partial, false);
    assert.equal(viewOf(mix!, "1.")!.items.length, 3);
  });
  test("no hit hides the group", () => {
    assert.equal(viewOf(mix!, "zzz"), null);
  });
  test("a component the catalog does not list is still found by its Code Name", () => {
    const [gone] = groupEntries([e("Gone", "g")], new Map());
    assert.notEqual(viewOf(gone!, "gone"), null);
    assert.equal(viewOf(gone!, "null"), null, "a missing type must not read as the word null");
  });
});

describe("matchRuns", () => {
  test("marks each hit, keeping the original case", () => {
    assert.deepEqual(matchRuns("Gain.gain", "gain"), [{ text: "Gain", hit: true }, { text: ".", hit: false }, { text: "gain", hit: true }]);
    assert.deepEqual(matchRuns("abc", ""), [{ text: "abc", hit: false }]);
  });
  test("marks nothing when lower-casing changes the length, rather than a shifted run", () => {
    // "İ" lower-cases to two code units, so every index after it is one off in the original.
    assert.deepEqual(matchRuns("İ_gain", "gain"), [{ text: "İ_gain", hit: false }]);
  });
});

describe("editedKeys", () => {
  test("names the entries that are new or differ from the saved ones", () => {
    const saved = [e("A", "1"), e("A", "2")];
    const now = [e("A", "1"), e("A", "2", { max: 5 }), e("B", "1")];
    assert.deepEqual([...editedKeys(now, saved)].sort(), ["A\u00002", "B\u00001"]);
    assert.equal(editedKeys(saved, saved).size, 0);
  });
});

describe("parseOpen", () => {
  test("reads an array of names; anything else is nothing open", () => {
    assert.deepEqual(parseOpen('["A","B"]'), ["A", "B"]);
    assert.deepEqual(parseOpen('["A",3,null]'), ["A"]);
    assert.deepEqual(parseOpen('{"a":1}'), []);
    assert.deepEqual(parseOpen(null), []);
  });
});
