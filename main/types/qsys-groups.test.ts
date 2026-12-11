// The component-group rule the server and both pages share: longest prefix wins,
// case ignored, duplicates refused with the same fold, and the filter chips.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { chipsOf, duplicateOf, filterOf, groupOf, inFilter, parseComponentGroups, previewGroup, storedFilter, GroupsRefused, MAX_GROUPS, type ComponentGroup } from "./qsys-groups.js";

const MA: ComponentGroup = { name: "MA Distribution", prefix: "MA_Dist_" };
const MA_SHORT: ComponentGroup = { name: "MA", prefix: "MA_" };
const FOYER: ComponentGroup = { name: "Foyer", prefix: "Foyer_" };

const NAMES = ["MA_Dist_Mixer", "MA_Dist_Meters", "MA_Other", "Foyer_Selector", "foyer_openclosed", "Mixer_8x8_10", "Interface_3"];

describe("groupOf", () => {
  test("the longest matching prefix wins, whichever order the groups are in", () => {
    assert.equal(groupOf("MA_Dist_Mixer", [MA_SHORT, MA])?.name, "MA Distribution");
    assert.equal(groupOf("MA_Dist_Mixer", [MA, MA_SHORT])?.name, "MA Distribution");
    assert.equal(groupOf("MA_Other", [MA, MA_SHORT])?.name, "MA");
  });

  test("matching ignores case, both ways", () => {
    assert.equal(groupOf("foyer_openclosed", [FOYER])?.name, "Foyer");
    assert.equal(groupOf("Foyer_Selector", [{ name: "f", prefix: "FOYER_" }])?.name, "f");
  });

  test("lengths are compared folded: a prefix that grows when lower-cased is still the longer one", () => {
    // "İ" lower-cases to "i" plus a combining dot: "İx" is 2 characters, folded 3.
    const short = { name: "short", prefix: "i\u0307" };
    const long = { name: "long", prefix: "\u0130x" };
    assert.equal(groupOf("\u0130x_Mixer", [short, long])?.name, "long");
  });

  test("a Code Name no prefix starts is in no group", () => {
    assert.equal(groupOf("Mixer_8x8_10", [MA, FOYER]), null);
    assert.equal(groupOf("Interface_3", []), null);
  });
});

describe("parseComponentGroups", () => {
  test("keeps a good list, trimmed", () => {
    assert.deepEqual(parseComponentGroups([{ name: " Foyer ", prefix: " Foyer_ " }, MA]), [FOYER, MA]);
  });

  test("refuses a duplicate name or prefix, ignoring case, naming the group", () => {
    assert.throws(() => parseComponentGroups([MA, { name: "ma distribution", prefix: "X_" }]), /group 2: another group already has the name/);
    assert.throws(() => parseComponentGroups([MA, { name: "Other", prefix: "ma_dist_" }]), /group 2: another group already has the prefix/);
  });

  test("refuses empty, long, multi-line and non-text fields, a list too long, and anything not a list", () => {
    const bad: unknown[] = [
      [{ name: "", prefix: "A_" }],
      [{ name: "   ", prefix: "A_" }],
      [{ name: "x".repeat(65), prefix: "A_" }],
      [{ name: "A", prefix: "" }],
      [{ name: "A", prefix: "x".repeat(257) }],
      [{ name: "A\nB", prefix: "A_" }],
      [{ name: "A", prefix: "A_\u0000" }],
      [{ name: 5, prefix: "A_" }],
      [null],
      Array.from({ length: MAX_GROUPS + 1 }, (_, i) => ({ name: `G${i}`, prefix: `P${i}_` })),
      { groups: [] },
    ];
    for (const raw of bad) assert.throws(() => parseComponentGroups(raw), GroupsRefused, JSON.stringify(raw).slice(0, 80));
    assert.equal(parseComponentGroups(Array.from({ length: MAX_GROUPS }, (_, i) => ({ name: `G${i}`, prefix: `P${i}_` }))).length, MAX_GROUPS);
  });

  test("duplicateOf is the page's inline check, by the same fold", () => {
    assert.equal(duplicateOf([MA], { name: "MA DISTRIBUTION", prefix: "Z_" }), "name");
    assert.equal(duplicateOf([MA], { name: "New", prefix: "ma_DIST_" }), "prefix");
    assert.equal(duplicateOf([MA], { name: "New", prefix: "MA_" }), null);
  });
});

test("previewGroup: what a new prefix takes, and how many stay in a group with a longer one", () => {
  assert.deepEqual(previewGroup(NAMES, [MA], MA_SHORT), { takes: ["MA_Other"], stay: 2 });
  assert.deepEqual(previewGroup(NAMES, [MA_SHORT], MA), { takes: ["MA_Dist_Mixer", "MA_Dist_Meters"], stay: 0 });
  assert.deepEqual(previewGroup(NAMES, [], FOYER), { takes: ["Foyer_Selector", "foyer_openclosed"], stay: 0 });
});

describe("filter chips", () => {
  test("All, each group with its count, then Not in a group", () => {
    assert.deepEqual(
      chipsOf(NAMES, [MA, MA_SHORT, FOYER]).map((c) => `${c.label} ${c.count}`),
      ["All 7", "MA Distribution 2", "MA 1", "Foyer 2", "Not in a group 2"],
    );
  });

  test("a kept filter for a group that is gone is All; a group called none is not Not in a group", () => {
    const none: ComponentGroup = { name: "none", prefix: "N_" };
    assert.deepEqual(filterOf(storedFilter({ kind: "group", name: "Foyer" }), [FOYER]), { kind: "group", name: "Foyer" });
    assert.deepEqual(filterOf(storedFilter({ kind: "group", name: "Foyer" }), [MA]), { kind: "all" });
    assert.deepEqual(filterOf(storedFilter({ kind: "group", name: "none" }), [none]), { kind: "group", name: "none" });
    assert.deepEqual(filterOf(storedFilter({ kind: "none" }), [none]), { kind: "none" });
    assert.deepEqual(filterOf(null, [MA]), { kind: "all" });
    assert.deepEqual(filterOf("garbage", [MA]), { kind: "all" });
  });

  test("inFilter shows a group's components, or those in none", () => {
    const groups = [MA, FOYER];
    assert.deepEqual(NAMES.filter((n) => inFilter(n, { kind: "group", name: "Foyer" }, groups)), ["Foyer_Selector", "foyer_openclosed"]);
    assert.deepEqual(NAMES.filter((n) => inFilter(n, { kind: "none" }, groups)), ["MA_Other", "Mixer_8x8_10", "Interface_3"]);
    assert.equal(NAMES.filter((n) => inFilter(n, { kind: "all" }, groups)).length, NAMES.length);
  });
});
