// The rules every LAN target list shares: a name and a config text are one short line.
//
// A route refuses a bad one (400); a file the app reads back (a restore, a view
// import) is fitted and the change said once, never refused, so one odd field in
// a backup does not lose the rest.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { captureConsole } from "./fixtures/capture-console.js";
import { targetEntries } from "./restore-check.js";
import {
  InvalidTargetPatchError,
  OSC_CONFIG_RULES,
  TARGET_NAME_MAX,
  TARGET_TEXT_MAX,
  createdTargetName,
  fitTargetEntry,
  newTargetName,
  parseTargetPatch,
  targetName,
} from "./target-list.js";

describe("a target's name", () => {
  test("is trimmed text of one line of at most the cap", () => {
    assert.equal(targetName("  Front of house "), "Front of house");
    assert.equal(targetName("x".repeat(TARGET_NAME_MAX)).length, TARGET_NAME_MAX);
  });

  test("is refused when it breaks a bound", () => {
    for (const bad of ["a\nb", "a\u0000b", "x".repeat(TARGET_NAME_MAX + 1), "\u202ereversed", "", "  ", 5, null]) {
      assert.throws(() => targetName(bad), InvalidTargetPatchError, JSON.stringify(bad)?.slice(0, 30));
    }
  });

  test("on a PATCH, the 1,000,012-character name with a newline and a NUL is refused", () => {
    assert.throws(() => parseTargetPatch({ name: `line1\nline2\u0000${"x".repeat(1e6)}` }), InvalidTargetPatchError);
  });

  test("a create takes none, a blank or a good one, and refuses the rest rather than numbering over it", () => {
    assert.equal(createdTargetName(undefined), undefined);
    assert.equal(createdTargetName("  "), undefined);
    assert.equal(createdTargetName(" Stage "), "Stage");
    for (const bad of ["a\nb", "y".repeat(500_000), 5]) assert.throws(() => createdTargetName(bad), InvalidTargetPatchError);
    assert.equal(newTargetName(undefined, "OSC target", []), "OSC target 1");
  });

  test("a PATCH that sends back the name or text already stored is not refused for a bound added since", () => {
    const longName = "n".repeat(300);
    const longHost = "h".repeat(400);
    const kept = { name: longName, config: { host: longHost } };
    const rules = OSC_CONFIG_RULES;
    assert.deepEqual(parseTargetPatch({ name: longName, config: { host: longHost, port: 5 } }, { configRules: rules, kept }).name, longName);
    assert.throws(() => parseTargetPatch({ config: { host: `${longHost}x` } }, { configRules: rules, kept }), InvalidTargetPatchError);
    assert.throws(() => parseTargetPatch({ name: `${longName}x` }, { kept }), InvalidTargetPatchError);
  });
});

describe("a config text", () => {
  test("a host or address past the cap, or with a line break, is refused on a PATCH", () => {
    for (const host of ["h".repeat(TARGET_TEXT_MAX + 1), "a\nb", "h".repeat(300_000)]) {
      assert.throws(() => parseTargetPatch({ config: { host } }, { configRules: OSC_CONFIG_RULES }), InvalidTargetPatchError);
    }
    assert.doesNotThrow(() => parseTargetPatch({ config: { host: "h".repeat(TARGET_TEXT_MAX), subscribeAddress: "" } }, { configRules: OSC_CONFIG_RULES }));
  });
});

describe("a target read from a file", () => {
  test("a restore fits a name, drops a bad host, keeps the rest, and says each once", (t) => {
    const warns = captureConsole(t, "warn");
    const raw = [
      { id: "a", name: `line1\nline2 ${"x".repeat(200)}`, enabled: true, config: { host: "h\nost", port: 7000, subscribeAddress: "/ok" } },
      { id: "b", name: "Fine", enabled: false, config: { host: "192.168.1.50" } },
    ];
    const out = targetEntries(raw, "the OSC targets", "osc", OSC_CONFIG_RULES);
    assert.equal(out.length, 2, "an entry was dropped for one bad field");
    assert.ok(typeof out[0]!.name === "string" && out[0]!.name.length <= TARGET_NAME_MAX && !out[0]!.name.includes("\n"));
    assert.deepEqual(out[0]!.config, { port: 7000, subscribeAddress: "/ok" });
    assert.deepEqual(out[1], raw[1]);
    assert.equal(warns.length, 2, `one line per change: ${JSON.stringify(warns)}`);
    assert.match(warns[0]!, /^\[config-snapshot\] restore: target a's name /);
    assert.match(warns[1]!, /^\[config-snapshot\] restore: target a's host /);
    assert.ok(warns.every((w) => !w.includes("\n")));
  });

  test("a name that fits to nothing is the id", () => {
    const out = fitTargetEntry({ id: "z9", name: "\n\n", config: {} }, {}, () => {});
    assert.equal(out.name, "z9");
  });

  test("an entry that already fits comes back as it is, with nothing said", () => {
    const entry = { id: "a", name: "ok", config: { host: "h" } };
    const out = fitTargetEntry(entry, OSC_CONFIG_RULES, () => assert.fail("said something about a fitting entry"));
    assert.equal(out, entry);
  });
});
