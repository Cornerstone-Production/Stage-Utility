// The cues the app ships — see builtin-cues.ts.
//
// What is guarded, and why each is a bug rather than a nicety:
//
//  - THE TABLE IS REAL. Every action id in it exists in AUTOMATION_ACTIONS and
//    every state ref parses. A typo in either is a cue that appears in Home
//    Assistant, is pressed during a service, and answers "no action" — or a
//    switch that reads unknown forever with nothing anywhere saying why.
//  - THE COUNT IS EXACT. A floor with slack is how three config stores went
//    missing from every backup with the suite green; here it would be how a
//    whole integration's built-ins stopped being offered.
//  - THE FIXED SWITCHES BIND WHAT THEIR ACTION IMPLIES. The design is that a
//    built-in switch is the pair `implicitStateBinding` would have produced, so
//    the two are compared rather than trusted to stay in step.
//  - A DISABLED INTEGRATION OFFERS NOTHING. Otherwise Home Assistant carries an
//    OBS recording switch on an install with no OBS.
//  - A STORED RULE WINS. An install that built its own OBS pair last week must
//    not get a second entity under the same name on upgrade.
//
// NOT tested here: that the manifest carries `builtin: true` and the tone (see
// cue-manifest.test.ts), and that the set changing bumps the version (see
// builtin-cues-manifest.test.ts).

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// integration-manager and pvp-service resolve the data directory at import.
tempDataDir("builtin-cues-");

const {
  FIXED_BUTTONS,
  FIXED_SWITCHES,
  BUILTIN_ID_PREFIX,
  __resetBuiltinCues,
  builtinCueRules,
  builtinCuesDeps,
  builtinInputsChanged,
  builtinTone,
  isBuiltinRule,
  layerButtons,
  layerSlug,
  layerSwitches,
  reservedCueNames,
} = await import("./builtin-cues.js");
const { AUTOMATION_ACTIONS } = await import("./automation-actions.js");
const { APP_STATE_FAMILIES, appStateFamilyRef, parseAppStateRef } = await import(
  "./app-state-sources.js"
);
const { implicitStateBinding, cuePairs } = await import("./cue-pairs.js");
const { isValidCueName } = await import("./automation-triggers.js");
const { CALL_TRIGGER_ID } = await import("./cue-aliases.js");
type Rule = import("../types/automation.js").Rule;

let ENABLED = new Set<string>();
let CONFIGURED = new Set<string>();
let CONNECTED = new Set<string>();
let LAYERS: string[] = [];
let CHANGED = 0;
let heard: ReturnType<typeof recordConsole>;

beforeEach((t) => {
  ENABLED = new Set(["obs", "reaper", "pvp"]);
  CONFIGURED = new Set(["planning-center"]);
  CONNECTED = new Set(["planning-center"]);
  LAYERS = [];
  CHANGED = 0;
  heard = recordConsole(t);
  builtinCuesDeps.enabled = () => ENABLED;
  builtinCuesDeps.configured = () => CONFIGURED;
  builtinCuesDeps.connected = () => CONNECTED;
  builtinCuesDeps.pvpLayers = () => LAYERS;
  builtinCuesDeps.changed = () => {
    CHANGED++;
  };
  __resetBuiltinCues();
});

/** One stored cue, as the engine holds it. */
function stored(name: string, label = `Rule ${name}`): Rule {
  return {
    id: name,
    name: label,
    enabled: true,
    trigger: { id: CALL_TRIGGER_ID, params: { name } },
    conditions: [],
    action: { id: "log.message", params: { text: "x" } },
    cooldownSec: 0,
    oncePerService: false,
  };
}

const cueNames = (rules: Rule[]): string[] =>
  rules.map((r) => String(r.trigger.params.name));

/** The count lines said so far. */
const offeredLines = (): string[] => heard.text("log").filter((l) => l.includes("built-in cues offered"));

describe("the table", () => {
  test("every action id exists and every state ref parses", () => {
    const layer = "Lower Thirds";
    const defs = [
      ...FIXED_SWITCHES,
      ...layerSwitches(layer, layerSlug(layer)),
    ];
    for (const s of defs) {
      assert.ok(AUTOMATION_ACTIONS[s.on.id], `${s.base} ON action ${s.on.id} does not exist`);
      assert.ok(AUTOMATION_ACTIONS[s.off.id], `${s.base} OFF action ${s.off.id} does not exist`);
      assert.ok(
        parseAppStateRef(s.binding.variable),
        `${s.base} state ref ${s.binding.variable} does not parse`,
      );
      // An ON value equal to the OFF value is a switch that could never be
      // read; stateBindingProblem refuses it from an operator, and the table
      // must not be able to ship it either.
      assert.notEqual(s.binding.onValue, s.binding.offValue, `${s.base} on and off values match`);
      for (const n of [`${s.base}_on`, `${s.base}_off`]) {
        assert.ok(isValidCueName(n), `${n} is not a usable cue name`);
      }
    }
    for (const b of [...FIXED_BUTTONS, ...layerButtons(layer, layerSlug(layer))]) {
      assert.ok(AUTOMATION_ACTIONS[b.action.id], `${b.base} action ${b.action.id} does not exist`);
      assert.ok(isValidCueName(b.base), `${b.base} is not a usable cue name`);
    }
  });

  test("the counts are exactly 4 switches, 3 buttons, and 3 per layer", () => {
    // The two fixed lists as exact sorted sets of base names, not bare counts —
    // a count cannot tell an add plus a remove from no change, and a sorted
    // list merges cleanly when two branches each add a different built-in.
    assert.deepEqual(
      FIXED_SWITCHES.map((s) => s.base).sort(),
      ["obs_record", "obs_stream", "obs_virtual_cam", "reaper_record"],
      "a fixed switch was added or removed; update this list deliberately",
    );
    assert.deepEqual(
      FIXED_BUTTONS.map((b) => b.base).sort(),
      ["display_refresh", "pco_advance", "pvp_clear_workspace"],
      "a fixed button was added or removed; update this list deliberately",
    );
    // Per-layer shape, fixed by the spec's table rather than an evolving
    // registry — a plain count is the right guard here.
    assert.equal(layerSwitches("Lyrics", "lyrics").length, 2);
    assert.equal(layerButtons("Lyrics", "lyrics").length, 1);

    LAYERS = ["Lyrics", "Lower Thirds"];
    const rules = builtinCueRules([]);
    // Two rules per switch, one per button. 4 + 2×2 switches = 8, and
    // 3 + 2×1 buttons = 5.
    assert.equal(rules.length, 8 * 2 + 5);
    assert.deepEqual(cueNames(rules).sort(), [
      "display_refresh",
      "obs_record_off",
      "obs_record_on",
      "obs_stream_off",
      "obs_stream_on",
      "obs_virtual_cam_off",
      "obs_virtual_cam_on",
      "pco_advance",
      "pvp_clear_workspace",
      "pvp_lower_thirds_clear",
      "pvp_lower_thirds_muted_off",
      "pvp_lower_thirds_muted_on",
      "pvp_lower_thirds_shown_off",
      "pvp_lower_thirds_shown_on",
      "pvp_lyrics_clear",
      "pvp_lyrics_muted_off",
      "pvp_lyrics_muted_on",
      "pvp_lyrics_shown_off",
      "pvp_lyrics_shown_on",
      "reaper_record_off",
      "reaper_record_on",
    ]);
  });

  test("a fixed switch binds exactly what its ON action implies", () => {
    for (const s of FIXED_SWITCHES) {
      assert.deepEqual(
        s.binding,
        implicitStateBinding(s.on),
        `${s.base} does not bind what its ON action implies`,
      );
    }
  });

  test("the shown pair is the hidden family, inverted", () => {
    // Compared against the FAMILY'S OWN values rather than against "on" and
    // "off" written out here: the registry is what the reader answers with, so
    // a family that ever reported a different pair of values would give a
    // switch that reads unknown forever while this file went on agreeing with
    // itself.
    const hidden = APP_STATE_FAMILIES.get("pvp.layer-hidden")!;
    const muted_ = APP_STATE_FAMILIES.get("pvp.layer-muted")!;
    const [shown, muted] = layerSwitches("Lyrics", "lyrics");
    assert.deepEqual(shown!.binding, {
      variable: appStateFamilyRef("pvp.layer-hidden", "Lyrics"),
      // INVERTED: the switch is on when the layer is NOT hidden.
      onValue: hidden.offValue,
      offValue: hidden.onValue,
    });
    assert.deepEqual(muted!.binding, {
      variable: appStateFamilyRef("pvp.layer-muted", "Lyrics"),
      onValue: muted_.onValue,
      offValue: muted_.offValue,
    });
    // And the ref really is the one the reader parses back to that layer.
    const parsed = parseAppStateRef(shown!.binding.variable);
    assert.equal(parsed?.kind === "family" && parsed.param, "Lyrics");
  });

  test("only the live switches carry a tone", () => {
    const live = FIXED_SWITCHES.filter((s) => s.tone === "live").map((s) => s.base);
    assert.deepEqual(live, ["obs_record", "obs_stream", "reaper_record"]);
    assert.equal(builtinTone("obs_record"), "live");
    assert.equal(builtinTone("obs_virtual_cam"), undefined);
    assert.equal(builtinTone("haze"), undefined);
  });

  test("a built-in rule is a bound pair with no conditions", () => {
    ENABLED = new Set(["obs"]);
    CONNECTED = new Set();
    const rules = builtinCueRules([]);
    const pairs = cuePairs(rules);
    assert.deepEqual(pairs.map((p) => p.base), ["obs_record", "obs_stream", "obs_virtual_cam"]);
    assert.deepEqual(pairs[0]!.binding, {
      variable: "app:obs.recording",
      onValue: "on",
      offValue: "off",
    });
    for (const r of rules) {
      assert.deepEqual(r.conditions, [], `${r.id} carries a condition`);
      assert.ok(isBuiltinRule(r));
      assert.ok(r.id.startsWith(BUILTIN_ID_PREFIX));
      assert.equal(r.enabled, true);
    }
    // A switch half is idempotent through the call route, so it needs no
    // cooldown; a button has nothing to read and carries one.
    assert.equal(rules.find((r) => r.trigger.params.name === "obs_record_on")!.cooldownSec, 0);
  });

  test("a button carries a one second cooldown", () => {
    const refresh = builtinCueRules([]).find((r) => r.trigger.params.name === "display_refresh")!;
    assert.equal(refresh.cooldownSec, 1);
  });
});

describe("slugs", () => {
  test("a layer name becomes a usable cue name", () => {
    assert.equal(layerSlug("Lower Thirds"), "lower_thirds");
    assert.equal(layerSlug("Lyrics"), "lyrics");
    assert.equal(layerSlug("Lower Thirds / 2"), "lower_thirds_2");
    assert.equal(layerSlug("  Key  "), "key");
    assert.equal(layerSlug("!!!"), "");
    // Not accent-folded: a built-in's name is derived live from the layer, and existing names must not move.
    assert.equal(layerSlug("Café"), "caf");
  });

  test("a layer that cannot be named is skipped, and a duplicate slug is too", () => {
    LAYERS = ["!!!", "Lyrics", "lyrics"];
    const names = cueNames(builtinCueRules([])).filter((n) => n.startsWith("pvp_"));
    assert.deepEqual(names.sort(), [
      "pvp_clear_workspace",
      "pvp_lyrics_clear",
      "pvp_lyrics_muted_off",
      "pvp_lyrics_muted_on",
      "pvp_lyrics_shown_off",
      "pvp_lyrics_shown_on",
    ]);
  });
});

describe("gating", () => {
  test("a disabled integration offers nothing", () => {
    ENABLED = new Set();
    CONFIGURED = new Set();
    CONNECTED = new Set();
    LAYERS = ["Lyrics"];
    assert.deepEqual(cueNames(builtinCueRules([])), ["display_refresh"]);
  });

  test("Planning Center is offered when configured, connected or not", () => {
    CONFIGURED = new Set();
    CONNECTED = new Set();
    assert.equal(cueNames(builtinCueRules([])).includes("pco_advance"), false);
    CONFIGURED = new Set(["planning-center"]);
    assert.equal(cueNames(builtinCueRules([])).includes("pco_advance"), true);
    CONNECTED = new Set(["planning-center"]);
    assert.equal(cueNames(builtinCueRules([])).includes("pco_advance"), true);
  });

  test("PVP going offline keeps its layers listed", () => {
    LAYERS = ["Lyrics"];
    assert.ok(cueNames(builtinCueRules([])).includes("pvp_lyrics_shown_on"));
    // PVP publishes PVP_OFFLINE, whose layers are empty. Dropping the entities
    // here is what would make Home Assistant churn on every reconnect.
    LAYERS = [];
    assert.ok(cueNames(builtinCueRules([])).includes("pvp_lyrics_shown_on"));
    // Switching the integration off is the operator saying they are done.
    ENABLED = new Set(["obs"]);
    assert.equal(cueNames(builtinCueRules([])).some((n) => n.startsWith("pvp_lyrics")), false);
  });
});

describe("a stored rule owns its name", () => {
  test("the built-in with that base is not offered, and says so once", () => {
    ENABLED = new Set(["obs"]);
    CONNECTED = new Set();
    const rules = builtinCueRules([stored("obs_record_on", "REC on")]);
    assert.equal(cueNames(rules).includes("obs_record_on"), false);
    assert.equal(cueNames(rules).includes("obs_record_off"), false, "half a pair was offered");
    assert.ok(cueNames(rules).includes("obs_stream_on"), "the other switches went too");
    const said = heard.text("log").filter((l) => l.includes("not offered"));
    assert.deepEqual(said, [
      '[cues] built-in obs_record not offered: rule "REC on" owns obs_record_on',
    ]);
    // Rebuilt on every manifest read; only a CHANGE is worth a line.
    heard.lines.length = 0;
    builtinCueRules([stored("obs_record_on", "REC on")]);
    // Every level, not only log: that nothing was said is the point here.
    assert.deepEqual(heard.text(), []);
  });

  test("a former name owns it too", () => {
    ENABLED = new Set(["obs"]);
    CONNECTED = new Set();
    const rule = stored("rec_on", "REC on");
    rule.trigger.params.aliases = "obs_record_on";
    assert.equal(cueNames(builtinCueRules([rule])).includes("obs_record_on"), false);
  });

  test("the OFF half alone suppresses the pair", () => {
    ENABLED = new Set(["obs"]);
    CONNECTED = new Set();
    const rules = builtinCueRules([stored("obs_record_off", "REC off")]);
    assert.equal(cueNames(rules).includes("obs_record_on"), false);
  });
});

describe("the count line", () => {
  test("says the totals per integration, and only when they change", () => {
    LAYERS = ["Lyrics", "Lower Thirds"];
    builtinCueRules([]);
    assert.deepEqual(offeredLines(), [
      "[cues] 13 built-in cues offered (obs 3, reaper 1, pvp 7, app 2)",
    ]);
    heard.lines.length = 0;
    builtinCueRules([]);
    // Every level, not only log: that nothing was said is the point here.
    assert.deepEqual(heard.text(), [], "an unchanged set said something");
    ENABLED = new Set(["reaper"]);
    CONFIGURED = new Set();
    CONNECTED = new Set();
    builtinCueRules([]);
    assert.deepEqual(offeredLines(), ["[cues] 2 built-in cues offered (reaper 1, app 1)"]);
  });
});

describe("reserved names", () => {
  test("cover both halves of every fixed switch and every fixed button", () => {
    const reserved = reservedCueNames();
    assert.equal(reserved.size, 4 * 2 + 3);
    assert.ok(reserved.has("obs_record_on"));
    assert.ok(reserved.has("obs_record_off"));
    assert.ok(reserved.has("display_refresh"));
    // A PVP layer name is the operator's own word. Reserving it would refuse a
    // rule that was legal yesterday because somebody renamed a layer.
    assert.equal(reserved.has("pvp_lyrics_shown_on"), false);
  });
});

describe("the set changing", () => {
  test("an integration with no built-ins announces nothing", () => {
    // The signature is the OFFERED CUE NAMES, not the inputs they come from.
    // Built from the inputs, switching ProPresenter on — which offers no
    // built-in at all — bumped the manifest version and made every Home
    // Assistant entity re-read for nothing.
    builtinInputsChanged();
    ENABLED = new Set(["obs", "reaper", "pvp", "propresenter"]);
    builtinInputsChanged();
    assert.equal(CHANGED, 0, "enabling an integration with no built-ins announced a change");
    ENABLED = new Set(["obs", "reaper", "pvp"]);
    builtinInputsChanged();
    assert.equal(CHANGED, 0);
  });

  test("Planning Center disconnecting and reconnecting announces its availability, not a new set", () => {
    builtinInputsChanged();
    const names = () => cueNames(builtinCueRules([])).sort();
    const before = names();
    CONNECTED = new Set();
    builtinInputsChanged();
    assert.equal(CHANGED, 1, "a disconnect did not announce that Next item is unavailable");
    assert.deepEqual(names(), before, "a disconnect changed which cues are offered");
    CONNECTED = new Set(["planning-center"]);
    builtinInputsChanged();
    assert.equal(CHANGED, 2, "a reconnect did not announce that Next item is available");
    assert.deepEqual(names(), before, "a reconnect changed which cues are offered");
    // Taking the credentials away removes the cue.
    CONFIGURED = new Set();
    builtinInputsChanged();
    assert.equal(CHANGED, 3);
    assert.equal(names().includes("pco_advance"), false);
  });

  test("PVP going offline and back announces nothing", () => {
    LAYERS = ["Lyrics"];
    builtinInputsChanged();
    // PVP publishes PVP_OFFLINE, whose layers are empty, and publishes them
    // again on reconnect. The offered set never changed — the last layers are
    // kept deliberately — so the version must not flap on every reconnect.
    LAYERS = [];
    builtinInputsChanged();
    assert.equal(CHANGED, 0, "a disconnect announced a change");
    LAYERS = ["Lyrics"];
    builtinInputsChanged();
    assert.equal(CHANGED, 0, "a reconnect announced a change");
  });

  test("the layers are recorded by the signature, not only by a read", () => {
    // The `pvp:status` listener calls builtinInputsChanged on every status,
    // which is what keeps the retention alive on a server that has never had
    // its manifest read — nothing reads it on an install with no Home
    // Assistant and no panel open until somebody opens one.
    LAYERS = ["Lyrics"];
    builtinInputsChanged();
    LAYERS = [];
    assert.ok(
      cueNames(builtinCueRules([])).includes("pvp_lyrics_shown_on"),
      "a layer seen only on the channel was forgotten",
    );
  });

  test("announces only when the inputs move", () => {
    builtinInputsChanged();
    assert.equal(CHANGED, 0, "the first call announced on a set that had not changed");
    builtinInputsChanged();
    assert.equal(CHANGED, 0);
    // OBS switched OFF: three switches stop being offered, which every
    // integration has to be told about.
    ENABLED = new Set(["reaper", "pvp"]);
    builtinInputsChanged();
    assert.equal(CHANGED, 1);
    builtinInputsChanged();
    assert.equal(CHANGED, 1);
    LAYERS = ["Lyrics"];
    builtinInputsChanged();
    assert.equal(CHANGED, 2, "a PVP layer name change said nothing");
    LAYERS = ["Lyrics", "Key"];
    builtinInputsChanged();
    assert.equal(CHANGED, 3);
  });
});
