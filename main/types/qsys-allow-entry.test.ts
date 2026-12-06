import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { MAX_LABEL, allowEntryFor, allowableEntry } from "./qsys-allow-entry.js";

describe("allowEntryFor", () => {
  test("takes the Core's range, and none when the Core reports none or half of one", () => {
    assert.deepEqual(allowEntryFor("Lobby_Mixer", { Name: "output.1.gain", ValueMin: -100, ValueMax: 20 }), {
      component: "Lobby_Mixer",
      control: "output.1.gain",
      label: "Lobby_Mixer output.1.gain",
      min: -100,
      max: 20,
      confirm: "none",
    });
    for (const c of [{ Name: "x" }, { Name: "x", ValueMin: 0 }, { Name: "x", ValueMin: 5, ValueMax: 1 }]) {
      const e = allowEntryFor("Zone 1", c);
      assert.deepEqual([e.min, e.max], [null, null]);
    }
  });

  test("two components' gain get distinct labels", () => {
    const a = allowEntryFor("Mixer A", { Name: "gain" });
    const b = allowEntryFor("Mixer B", { Name: "gain" });
    assert.notEqual(a.label, b.label);
  });

  test("a long name is cut to the label limit", () => {
    assert.equal(allowEntryFor("C", { Name: "n".repeat(500) }).label.length, MAX_LABEL);
  });
});

describe("allowableEntry: what the writer would accept, as an entry", () => {
  const float = { Name: "gain", Type: "Float", Direction: "Read/Write", ValueMin: -100, ValueMax: 20 };
  test("a writable number gets the Core's own range; an on-off, text or trigger control needs none", () => {
    assert.deepEqual(allowableEntry("mixer", "Mix", float), { component: "Mix", control: "gain", label: "Mix gain", min: -100, max: 20, confirm: "none" });
    for (const Type of ["Boolean", "Text", "Trigger", "State Trigger"]) {
      const e = allowableEntry("mixer", "Mix", { Name: "x", Type, Direction: "Read/Write" });
      assert.deepEqual(e && [e.min, e.max], [null, null], Type);
    }
  });

  test("never a read-only control, a meter, anything on a meter component, or a number with no range", () => {
    const refused: [string, string, object][] = [
      ["a read-only control", "mixer", { ...float, Direction: "Read Only" }],
      ["a meter on a mixer, by name", "mixer", { ...float, Name: "meter.1" }],
      ["a meter on a mixer, by type", "mixer", { ...float, Name: "level", Type: "Meter" }],
      ["a meter's own level", "meter2", { ...float, Name: "meter.1" }],
      ["a setting on a meter component", "meter2", { ...float, Name: "hold.time" }],
      ["a number the Core gives no range", "mixer", { Name: "pan", Type: "Float", Direction: "Read/Write" }],
      ["a number with half a range", "mixer", { ...float, ValueMax: undefined }],
    ];
    for (const [what, type, c] of refused) assert.equal(allowableEntry(type, "Mix", c as never), null, what);
  });
});
