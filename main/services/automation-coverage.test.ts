// Every integration must be reachable from a rule.
//
// Entries are hand-written per integration, which is deliberate — each reads in
// its own words. The cost is drift: a new integration would otherwise have no
// automation until somebody remembered. This turns that from "noticed months
// later" into "fails on the pull request", and names the id that is missing.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { AUTOMATION_CONDITIONS } from "./automation-conditions.js";
import { SourceProgram, sourceFiles } from "./fixtures/ast-scan.js";
import { AUTOMATION_TRIGGERS, CALL_CHANNEL, INTEGRATIONS } from "./automation-triggers.js";
import { INTEGRATION_IDS } from "./integration-ids.js";

/**
 * Channels something actually broadcasts, READ OFF THE SOURCE.
 *
 * This was a hand-maintained literal set, and the test below that asks whether
 * anything publishes the call channel was green with a real
 * `broadcast("cue:call", …)` added to stage-controller — the set simply did not
 * know. It is now scanned: every call to broadcaster.ts's `broadcast` and
 * event-stream's `sseWrite` under main/services, walked recursively, tests
 * excluded.
 *
 * Resolved by the type checker, not by name (ast-scan.ts SourceProgram): a call
 * through an `as` import is a call to broadcast, `this.broadcast()` is not, a
 * channel is whatever single string its type is (a constant in the file or
 * imported, never a parameter that happens to share a constant's name), and a
 * comment or a string naming a call cannot satisfy it. Every call whose channel
 * is not one string, and every other reference (`const fire = broadcast`,
 * `broadcast.call(…)`), is listed in UNRESOLVED below, exactly: a call the scan
 * skipped is a channel it cannot see, which is how `broadcast(CALL_CHANNEL, {})`
 * once passed "nothing broadcasts the call channel". The channels found are an
 * exact list too.
 *
 * The status integrations (`obs:status`, `spl:metrics` and the rest) hand their
 * channel to the StatusIntegration constructor, which publishes it; those are
 * read off each subclass's `super(…)` the same way.
 */
function scanBroadcastChannels(program = new SourceProgram(sourceFiles("main/services"))): { channels: Set<string>; unresolved: string[] } {
  const scans = [
    program.callArgs(program.exported("main/services/broadcaster.ts", "broadcast"), 0),
    program.callArgs(program.topLevel("main/services/event-stream.ts", "sseWrite"), 1),
    program.constructorArgs(program.exported("main/services/integration-base.ts", "StatusIntegration"), "channel"),
  ];
  return {
    channels: new Set(scans.flatMap((s) => s.values)),
    unresolved: scans.flatMap((s) => s.unresolved),
  };
}

const { channels: BROADCAST_CHANNELS, unresolved: UNRESOLVED_CALLS } = scanBroadcastChannels();

/** Every channel broadcast under main/services, sorted, one per line. */
const EXPECTED_CHANNELS = [
  "attendance:history",
  "automation:log",
  "automation:rules",
  "automation:settings",
  "baptism:rebuilt",
  "baptism:state",
  "boards:changed",
  "calendar:grid",
  "companion:signals",
  "cues",
  "cues:all",
  "display:refresh",
  "displays:presence",
  "home:snoozes",
  "integrations:state-changed",
  "kiosk:devices",
  "messages:state",
  "obs:status",
  "osc:feedback",
  "osc:targets-changed",
  "patch:updated",
  "pco:live",
  "people:count",
  "prodcom:channels",
  "prodcom:transcript",
  "propresenter:instances",
  "propresenter:status",
  "pvp:status",
  "pvp:time",
  "reaper:status",
  "resi:devices",
  "resi:feeds",
  "resi:status",
  "rosstalk:simulated",
  "rosstalk:targets-changed",
  "scores:favourites-changed",
  "scores:status",
  "security:host-names",
  "server:hello",
  "service-timeline:history",
  "servicecue:lists",
  "settings:allowedServiceTypeIds-changed",
  "slots:devices",
  "spl:history",
  "spl:metrics",
  "stage:state-changed",
  "stageplots:drafts",
  "stageplots:updated",
  "trends:prefs",
  "update:notice",
  "update:status",
  "video:probe",
  "video:state",
  "wireless:channels",
  "wireless:chargers",
  "wireless:connections-changed",
  "youtube:status",
];

/**
 * The calls whose channel the scan cannot read, sorted, one per line. Each
 * passes a channel it was handed: the integration bases publish the one their
 * constructor took (read off each subclass's `super(…)`), history-removed the
 * one its caller names, and ProPresenter names a second instance's channel by
 * its id. A new entry here is a channel no test checks.
 */
const EXPECTED_UNRESOLVED = [
  "main/services/history-removed.ts:announceRemoved: channel",
  "main/services/integration-base.ts:emit: this.channel",
  'main/services/propresenter-service.ts:constructor: id === "default" ? "propresenter:status" : `propresenter:status:${id}`',
  "main/services/propresenter-service.ts:emit: this.channel",
  "main/services/sensource-service.ts:emit: this.channel",
  "main/services/smaart-service.ts:publish: this.channel",
];

// The ways a call reached broadcast past a scan that matched the name `broadcast`,
// each in a file of its own beside the real ones. Every one must now show up as
// the call channel broadcast, or as a call the scan cannot read.
const PROBE = "main/services/zz-broadcast-probe.ts";
const probe = (text: string) => scanBroadcastChannels(new SourceProgram([], new Map([[PROBE, text]]), ["main/services/broadcaster.ts", "main/services/event-stream.ts", "main/services/integration-base.ts"]));
const SLIPPED_THROUGH: Array<[string, string, { channels: string[]; unresolved: string[] }]> = [
  [
    "an import under another name",
    `import { broadcast as send } from "./broadcaster.js";\nsend("cue:call", {});`,
    { channels: ["cue:call"], unresolved: [] },
  ],
  [
    "a namespace import",
    `import * as hub from "./broadcaster.js";\nhub.broadcast("cue:call", {});`,
    { channels: ["cue:call"], unresolved: [] },
  ],
  [
    "a const holding it",
    `import { broadcast } from "./broadcaster.js";\nconst fire = broadcast;\nfire("cue:call", {});`,
    { channels: [], unresolved: [`${PROBE}:<module>: fire = broadcast`] },
  ],
  [
    "Function.prototype.call",
    `import { broadcast } from "./broadcaster.js";\nbroadcast.call(null, "cue:call", {});`,
    { channels: [], unresolved: [`${PROBE}:<module>: broadcast.call`] },
  ],
  [
    "a parameter named like a constant",
    `import { broadcast } from "./broadcaster.js";\nimport { CALL_CHANNEL } from "./automation-triggers.js";\nvoid CALL_CHANNEL;\nexport function relay(CALL_CHANNEL: string) {\n  broadcast(CALL_CHANNEL, {});\n}`,
    { channels: [], unresolved: [`${PROBE}:relay: CALL_CHANNEL`] },
  ],
  [
    "a dynamic import, destructured",
    `export async function zz() {\n  const { broadcast } = await import("./broadcaster.js");\n  broadcast("cue:call", {});\n}`,
    { channels: [], unresolved: [`${PROBE}:zz: import("./broadcaster.js")`] },
  ],
  [
    "a namespace import, destructured",
    `import * as hub from "./broadcaster.js";\nconst { broadcast } = hub;\nbroadcast("cue:call", {});`,
    { channels: [], unresolved: [`${PROBE}:<module>: { broadcast } = hub`] },
  ],
  [
    "a new status integration",
    `import { StatusIntegration } from "./integration-base.js";\nexport class Zz extends StatusIntegration<{ connected: boolean }> {\n  constructor() {\n    super("[zz]", "cue:call", { connected: false });\n  }\n}`,
    { channels: ["cue:call"], unresolved: [] },
  ],
];

describe("the broadcast scan reads what a name is bound to", () => {
  for (const [what, text, expected] of SLIPPED_THROUGH) {
    test(what, () => {
      const { channels, unresolved } = probe(text);
      assert.deepEqual({ channels: [...channels].sort(), unresolved: unresolved.sort() }, expected);
    });
  }

  test("a method of the same name is not broadcast", () => {
    const { channels, unresolved } = probe(`export class Zz {\n  broadcast(_c: string) {}\n  go() {\n    this.broadcast("cue:call");\n  }\n}`);
    assert.deepEqual({ channels: [...channels], unresolved }, { channels: [], unresolved: [] });
  });
});

describe("automation coverage", () => {
  test("every integration appears in at least one trigger or condition", () => {
    const ids = [...Object.keys(AUTOMATION_TRIGGERS), ...Object.keys(AUTOMATION_CONDITIONS)];
    const missing = INTEGRATION_IDS.filter((id) => !ids.some((k) => k.startsWith(`${id}.`)));
    assert.deepEqual(
      missing,
      [],
      `No automation entries for: ${missing.join(", ")}. ` +
        "Add a trigger or condition for each, or this integration cannot be automated.",
    );
  });

  test("the trigger registry's integration list matches the shipped one", () => {
    // INTEGRATIONS carries the labels rules are written against; INTEGRATION_IDS
    // is what the manager ships. If they drift, an integration silently loses its
    // connect/disconnect pair or gains one for something that does not exist.
    assert.deepEqual(
      INTEGRATIONS.map((i) => i.id).sort(),
      [...INTEGRATION_IDS].sort(),
    );
  });

  test("every integration has a label, so no rule reads as a raw id", () => {
    for (const i of INTEGRATIONS) {
      assert.ok(i.label.trim().length > 0, `${i.id} has no label`);
      assert.notEqual(i.label, i.id, `${i.id} needs a human label, not its id`);
    }
  });

  test("every registered trigger names a channel that something broadcasts", () => {
    // A typo'd channel is a trigger that can never fire, and nothing else
    // would ever say so.
    //
    // CALL_CHANNEL is the one exemption, and the assertion below is what keeps
    // the exemption honest: a called cue is SUPPOSED to have no producer.
    for (const t of Object.values(AUTOMATION_TRIGGERS)) {
      if (t.channel === CALL_CHANNEL) continue;
      assert.ok(
        BROADCAST_CHANNELS.has(t.channel),
        `${t.id} watches unknown channel "${t.channel}"`,
      );
    }
  });

  test("the scan finds exactly the channels broadcast", () => {
    // EXACT, not a floor: without it the two tests around this pass on an empty
    // set, and a floor cannot tell a channel added and another lost from no change.
    assert.deepEqual([...BROADCAST_CHANNELS].sort(), EXPECTED_CHANNELS, "the channels broadcast under main/services changed; update EXPECTED_CHANNELS, deliberately");
  });

  test("every call the scan cannot read is one already known", () => {
    assert.deepEqual([...UNRESOLVED_CALLS].sort(), EXPECTED_UNRESOLVED, "a broadcast or sseWrite passes a channel the scan cannot read: use a string or a const, or list it here");
  });

  test("nothing broadcasts the call channel", () => {
    assert.equal(
      BROADCAST_CHANNELS.has(CALL_CHANNEL),
      false,
      `${CALL_CHANNEL} is broadcast somewhere under main/services now — a called ` +
        "cue could fire itself. Either stop broadcasting it, or give call.by-name a " +
        "channel nothing publishes.",
    );
  });

  test("exactly one trigger is call-only", () => {
    // An EXACT count, not a floor. A second trigger on this channel is a second
    // thing the engine's skip has to cover, and the skip is written once.
    const callOnly = Object.values(AUTOMATION_TRIGGERS).filter((t) => t.channel === CALL_CHANNEL);
    assert.deepEqual(callOnly.map((t) => t.id), ["call.by-name"]);
  });

  test("no two entries share an id", () => {
    for (const [key, t] of Object.entries(AUTOMATION_TRIGGERS)) {
      assert.equal(key, t.id, `trigger registered as "${key}" but declares id "${t.id}"`);
    }
    for (const [key, c] of Object.entries(AUTOMATION_CONDITIONS)) {
      assert.equal(key, c.id, `condition registered as "${key}" but declares id "${c.id}"`);
    }
  });
});
