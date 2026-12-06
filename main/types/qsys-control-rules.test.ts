// The rules for what a Core's control is, against the Type strings and value
// shapes a Core reports (Q-SYS Designer 10.0.1 in Emulate, probed over QRC).

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { componentTypeText, isOn, isReadOnlyDirection, kindOf, unwritableReason } from "./qsys.js";

describe("componentTypeText", () => {
  test("every component Type a Core reported, one per line, sorted, in plain words; an unknown one made readable, never dropped", () => {
    const table: [type: string, text: string][] = [
      // Read from a Core in Emulate over Component.GetComponents.
      ["custom_controls", "Custom controls"],
      ["device_controller_script", "Device controller script"],
      ["lcqln_line_in", "Lcqln line in"],
      ["meter2", "Meter"],
      ["mixer", "Mixer"],
      ["snapshot_controller", "Snapshot controller"],
      // A plugin reports its GUID and a hash; the made-up ones here stand for any.
      ["%PLUGIN%_00000000-1111-2222-3333-444444444444_%FP%_0123456789abcdef", "Plugin"],
      // Named by QSC's docs and this app's own tables, not yet seen on the Core.
      ["gain", "Gain"],
      ["router_with_output", "Router with output"],
      // Not in any table: readable, not raw.
      ["Some_NEW-type", "Some new type"],
      ["x", "X"],
      // Nothing to read: say so rather than draw a blank.
      ["", "Unknown"],
    ];
    for (const [type, text] of table) assert.equal(componentTypeText(type), text, JSON.stringify(type));
    const named = table.slice(0, 6).map(([t]) => t);
    assert.deepEqual(named, [...named].sort(), "the Core's types are not sorted");
  });
});

describe("kindOf", () => {
  test("every Type a Core reports, one per line, sorted, is the kind its writes follow", () => {
    const table: [type: string, value: unknown, kind: string][] = [
      ["Boolean", false, "boolean"],
      ["Boolean", 1, "boolean"],
      ["Float", -10, "number"],
      ["Integer", 0, "number"],
      ["State Trigger", 0, "trigger"],
      ["State Trigger", 2, "trigger"],
      ["Text", "Lobby", "text"],
      ["Trigger", 0, "trigger"],
    ];
    assert.deepEqual(table.map(([t]) => t), table.map(([t]) => t).sort(), "the table is not sorted");
    for (const [Type, Value, kind] of table) assert.equal(kindOf({ Type, Value }), kind, `${Type} with value ${String(Value)}`);
  });

  test("a snapshot's load.N (State Trigger) needs no allowlist range: it is a trigger, not a number", () => {
    assert.equal(unwritableReason({ Type: "State Trigger", Value: 0, Direction: "Read/Write" }, { min: null, max: null }), null);
  });
});

describe("isReadOnlyDirection", () => {
  test("every Direction a Core may report, one per line, sorted: Read and Read Only refuse writes", () => {
    const table: [direction: unknown, readOnly: boolean][] = [
      ["READ ONLY", true],
      ["Read", true],
      ["Read Only", true],
      ["Read/Write", false],
      ["ReadOnly", true],
      ["Write", false],
      ["read", true],
    ];
    assert.deepEqual(table.map(([d]) => d), table.map(([d]) => d).sort(), "the table is not sorted");
    for (const [d, readOnly] of table) assert.equal(isReadOnlyDirection(d), readOnly, `Direction ${JSON.stringify(d)}`);
    for (const d of [undefined, null, ""]) assert.equal(isReadOnlyDirection(d), false, `a missing Direction (${String(d)}) is not read-only`);
  });
});

describe("isOn", () => {
  test("a Boolean as a Core sends it, as true/false, 1/0 or 1.0/0.0, and as text", () => {
    for (const v of [true, 1, 1.0, "true", "TRUE", " true ", "1", "on", "ON"]) assert.equal(isOn(v), true, `${JSON.stringify(v)} is on`);
    for (const v of [false, 0, 0.0, -0, "false", "", null, undefined, Number.NaN, "muted", "unmuted", "0", "1.0", "off"]) assert.equal(isOn(v), false, `${JSON.stringify(v)} is off`);
  });
});
