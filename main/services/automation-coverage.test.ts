// Every integration must be reachable from a rule.
//
// Entries are hand-written per integration, which is deliberate — each reads in
// its own words. The cost is drift: a new integration would otherwise have no
// automation until somebody remembered. This turns that from "noticed months
// later" into "fails on the pull request", and names the id that is missing.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readdirSync } from "node:fs";
import * as path from "node:path";

import { AUTOMATION_CONDITIONS } from "./automation-conditions.js";
import { REPO, stringArgs } from "./fixtures/ast-scan.js";
import { AUTOMATION_TRIGGERS, CALL_CHANNEL, INTEGRATIONS } from "./automation-triggers.js";
import { INTEGRATION_IDS } from "./integration-ids.js";

/**
 * Channels something actually broadcasts, READ OFF THE SOURCE.
 *
 * This was a hand-maintained literal set, and the test below that asks whether
 * anything publishes the call channel was green with a real
 * `broadcast("cue:call", …)` added to stage-controller — the set simply did not
 * know. It is now scanned: every `broadcast("<channel>"` and
 * `sseWrite(res, "<channel>"` under main/services, walked recursively, tests
 * excluded.
 *
 * Parsed, not grepped (ast-scan.ts), so a comment or a string naming a call
 * cannot satisfy it. A constant is read through to its string, in the file or
 * imported (`broadcast(CUES_CHANNEL, …)`), and a call whose channel is neither
 * is listed in UNRESOLVED below, exactly: a call the scan skipped is a channel
 * it cannot see, which is how `broadcast(CALL_CHANNEL, {})` once passed "nothing
 * broadcasts the call channel". The channels found are an exact list too.
 *
 * The integration channels (`obs:status`, `reaper:status`, `resi:status`,
 * `youtube:status`, `spl:metrics`, `people:count`) are passed to the
 * IntegrationBase constructor and published from there, so no literal reaches
 * either call. They are added explicitly, and are the only hand-written entries
 * left.
 */
const INTEGRATION_BASE_CHANNELS = [
  "obs:status",
  "people:count",
  "reaper:status",
  "resi:status",
  "spl:metrics",
  "youtube:status",
];

/** Every .ts under a directory except tests, recursively. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function scanBroadcastChannels(): { channels: Set<string>; unresolved: string[] } {
  const channels = new Set<string>(INTEGRATION_BASE_CHANNELS);
  const unresolved: string[] = [];
  for (const file of sourceFiles(path.join(import.meta.dirname, "..", "services"))) {
    const rel = path.relative(REPO, file);
    for (const scan of [stringArgs(rel, "broadcast", 0), stringArgs(rel, "sseWrite", 1)]) {
      for (const channel of scan.values) channels.add(channel);
      unresolved.push(...scan.unresolved);
    }
  }
  return { channels, unresolved };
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
  "reaper:status",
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
 * constructor took (INTEGRATION_BASE_CHANNELS), and history-removed the one its
 * caller names. A new entry here is a channel no test checks.
 */
const EXPECTED_UNRESOLVED = [
  "main/services/history-removed.ts:announceRemoved: channel",
  "main/services/integration-base.ts:emit: this.channel",
  "main/services/propresenter-service.ts:emit: this.channel",
  "main/services/sensource-service.ts:emit: this.channel",
  "main/services/smaart-service.ts:publish: this.channel",
];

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
