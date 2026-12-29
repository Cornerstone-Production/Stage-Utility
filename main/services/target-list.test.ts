// The rules every LAN target list shares: a name and a config text are one short line.
//
// A route refuses a bad one (400); a file the app reads back (a restore, a view
// import) is fitted and the change said once, never refused, so one odd field in
// a backup does not lose the rest.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { targetEntries } from "./restore-check.js";
import {
  InvalidTargetPatchError,
  OSC_CONFIG_RULES,
  TARGET_NAME_MAX,
  TARGET_TEXT_MAX,
  WIRELESS_CONFIG_RULES,
  createdTargetName,
  fitTargetEntry,
  newTargetName,
  parseTargetPatch,
  storedTargetProblem,
  targetName,
} from "./target-list.js";

// stores.js is imported by the restore tests below; nothing may reach the machine's data dir.
tempDataDir("su-target-list-");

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

  test("a wireless connection's host is held the same way, and the rest of its config is its provider's", () => {
    const wireless = { providerId: true, configRules: WIRELESS_CONFIG_RULES, openConfig: true };
    for (const host of ["h".repeat(TARGET_TEXT_MAX + 1), "a\nb"]) {
      assert.throws(() => parseTargetPatch({ config: { host } }, wireless), InvalidTargetPatchError, `host ${JSON.stringify(host).slice(0, 20)}`);
    }
    const config = { host: "192.168.1.120", port: 2202, channels: 4, password: "x" };
    assert.deepEqual(parseTargetPatch({ config }, wireless).config, config, "a provider's own field was refused");
  });
});

describe("a target read from a file", () => {
  test("a restore fits a name, drops a bad host, keeps the rest, and says each once", (t) => {
    const said = recordConsole(t);
    const raw = [
      { id: "a", name: `line1\nline2 ${"x".repeat(200)}`, enabled: true, config: { host: "h\nost", port: 7000, subscribeAddress: "/ok" } },
      { id: "b", name: "Fine", enabled: false, config: { host: "192.168.1.50" } },
    ];
    const out = targetEntries(raw, "the OSC targets", "osc", OSC_CONFIG_RULES, "osc-targets.json", () => {}) as Record<string, unknown>[];
    assert.equal(out.length, 2, "an entry was dropped for one bad field");
    const name = out[0]!.name;
    assert.ok(typeof name === "string" && name.length <= TARGET_NAME_MAX && !name.includes("\n"));
    assert.deepEqual(out[0]!.config, { port: 7000, subscribeAddress: "/ok" });
    assert.deepEqual(out[1], raw[1]);
    const warns = said.text("warn");
    assert.equal(warns.length, 2, `one line per change: ${JSON.stringify(warns)}`);
    assert.match(warns[0]!, /^\[config-snapshot\] restore: target a's name in the OSC targets was /);
    assert.match(warns[1]!, /^\[config-snapshot\] restore: target a's host in the OSC targets was /);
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

// Each store's own restore check, run as a restore runs it: the rules are passed
// per store, and one that forgot its list's rules would restore any host at all.
describe("each target store's restore", () => {
  const cases = [
    ["osc-targets.json", "the OSC targets", { port: 8000 }],
    ["rosstalk-targets.json", "the RossTalk targets", { port: 7788, family: "carbonite" }],
    ["wireless-connections.json", "the wireless connections", { port: 2202 }],
  ] as const;
  for (const [file, list, rest] of cases) {
    test(`${file} drops a host that is not one short line, and says which list`, async (t) => {
      const said = recordConsole(t);
      const { restoreCheckFor } = await import("./stores.js");
      const run = restoreCheckFor(file);
      assert.ok(run, `${file} has no restore check`);
      const entry = { id: "t1", name: "Rack", enabled: false, providerId: "none", config: { host: "a\nb", ...rest } };
      const result = await run([entry]);
      assert.ok(result.ok, `the restore was refused: ${JSON.stringify(result)}`);
      const [out] = result.value as { config: Record<string, unknown> }[];
      assert.deepEqual(out!.config, rest, `${file} restored a multi-line host`);
      const warns = said.text("warn");
      assert.equal(warns.length, 1, JSON.stringify(warns));
      assert.ok(warns[0]!.startsWith(`[config-snapshot] restore: target t1's host in ${list} was `), warns[0]);
    });
  }
});

describe("a stored target with no config", () => {
  // Switched off or on, it is kept aside, named on its store's line: the OSC,
  // RossTalk and wireless panels read every listed target's config (the RossTalk
  // panel's host, port and family), and RossTalk's Test and send read it on a
  // target whatever its switch, so listing one would break the panel.
  test("is kept aside whether it is switched on or off", () => {
    for (const enabled of [true, false]) assert.equal(storedTargetProblem({ id: "t", name: "Hand-made", enabled }), "no config");
    assert.equal(storedTargetProblem({ id: "t", name: "Fine", enabled: false, config: {} }), null);
  });
});
