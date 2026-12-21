// A rules file this build did not write, driven end to end through the real bus.
//
// automation-rules.json is a CONFIG store: exported, imported, backed up and
// restored, and hand-editable. So the ids in it are strings the process did not
// author, and two of them used to be fatal:
//
//   - `AUTOMATION_CONDITIONS["constructor"]` answered with `Object`, which is
//     truthy, so `if (!def) return c.id` waved it through and `def.holds(...)`
//     threw `def.holds is not a function`;
//   - that throw happened inside `void this.handleBroadcast(...)`, a
//     fire-and-forget with nowhere for a rejection to go. On Node's default an
//     unhandled rejection EXITS THE PROCESS — so a restored archive carrying one
//     bad id took the server down on the next broadcast, mid-service.
//
// Everything here goes through the REAL store, the REAL engine and the REAL
// broadcaster — writing the file, calling init(), and publishing on the bus
// rather than calling the private handler. A unit test over
// firstFailingCondition would not have caught the second half.

import assert from "node:assert/strict";
import { test, describe, after, before } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { until } from "./fixtures/within.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const TMP = tempDataDir("stage-rules-disk-", { home: true });

/**
 * Anything that escaped a promise nobody awaited.
 *
 * Registered BEFORE the dynamic imports below, for two reasons. Registering a
 * listener at all is what stops node's default — exit non-zero — from killing
 * this file, so the assertion has to read the array rather than infer anything
 * from the run finishing. And importing the service graph is itself a chance for
 * an unrelated rejection to escape, which registering inside before() would let
 * kill the file instead of recording it. The assertion counts only what arrives
 * during the broadcast, so an unrelated one cannot fail this.
 */
const escaped: unknown[] = [];
const onUnhandled = (e: unknown) => escaped.push(e);
process.on("unhandledRejection", onUnhandled);

/**
 * A rules file with a prototype member name in every id position a rule has.
 *
 * Written as bytes rather than through addRule, because addRule is not the path
 * that matters: a restore drops the file in and the next boot reads it.
 */
const RULES = [
  {
    id: "rule-bad-condition",
    name: "condition named after a prototype member",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [{ id: "constructor", params: {} }],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: "rule-bad-action",
    name: "action named after a prototype member",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "__proto__", params: {} },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: "rule-bad-trigger",
    name: "trigger named after a prototype member",
    enabled: true,
    trigger: { id: "valueOf", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: "rule-bad-clock",
    name: "Restored clock rule",
    enabled: true,
    trigger: { id: "obs.streaming-started", params: {} },
    conditions: [{ id: "time.between", params: { from: "6pm", to: "23:59" } }],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: "rule-bad-days",
    name: "Restored days rule",
    enabled: true,
    trigger: { id: "call.by-name", params: { name: "restored_days" } },
    conditions: [{ id: "time.day-of-week", params: { days: "1," } }],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  // A hand edit that lost a step. Each of these stopped something: no trigger
  // stopped the server booting (the cue-name readers at start-up), and no action
  // threw out of the pass, so every rule after it on the channel never ran.
  {
    id: "rule-no-trigger",
    name: "no trigger at all",
    enabled: true,
    conditions: [],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: "rule-no-action",
    name: "no action at all",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    cooldownSec: 0,
    oncePerService: false,
  },
  // A trigger that throws on every snapshot (registered below, test only): what
  // a step the trigger cannot read does. It used to be swallowed with no word.
  {
    id: "rule-throws",
    name: "trigger that throws",
    enabled: true,
    trigger: { id: "test.throws", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  // A condition that is not a condition: it becomes one with no id, which no
  // condition has, so it never holds and the rule never runs.
  {
    id: "rule-null-condition",
    name: "condition that is null",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [null],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  // A switch, cooldown or once-per-service a hand edit left as text. `"false"`
  // is truthy, so a rule switched off this way still ran: off, and named.
  {
    id: "rule-text-switch",
    name: "switch as text",
    enabled: "false",
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
  },
  {
    id: "rule-text-flags",
    name: "cooldown and once as text",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: "600",
    oncePerService: "false",
  },
  // A confirm-before-running left as text: what it asked for is unknown, so off,
  // and the confirm asked for rather than dropped.
  {
    id: "rule-text-confirm",
    name: "confirm as text",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "must not run" } },
    cooldownSec: 0,
    oncePerService: false,
    confirmRequired: "no",
  },
  // LAST, so everything above it on pco:live gets its chance to stop it.
  {
    id: "rule-good",
    name: "an ordinary rule after the broken ones",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "ran" } },
    cooldownSec: 0,
    oncePerService: false,
  },
];

await fs.writeFile(path.join(TMP, "automation-rules.json"), JSON.stringify(RULES), "utf-8");

const { automationEngine } = await import("./automation-engine.js");
const { automationLog } = await import("./automation-log.js");
const { broadcast } = await import("./broadcaster.js");
const { errorMessage } = await import("./errors.js");
const { setAppTimeZone } = await import("./app-timezone.js");
const { AUTOMATION_TRIGGERS } = await import("./automation-triggers.js");
const { runActionButtonMigration } = await import("./action-button-migration.js");
const { automationRoutes } = await import("./routes/automation-routes.js");
const { callRoute } = await import("./routes/route-harness.js");

AUTOMATION_TRIGGERS["test.throws"] = {
  id: "test.throws",
  label: "Throws (test only)",
  help: "test",
  channel: "pco:live",
  params: [],
  didFire: () => {
    throw new TypeError("Cannot read properties of undefined (reading 'threshold')");
  },
};

/** What the start-up pass and init said, and what the broadcasts below add. */
const warned: string[] = [];
const realWarn = console.warn;
console.warn = (...args: unknown[]) => {
  warned.push(args.map(String).join(" "));
};

/** The start-up Button pass, run as boot runs it: from the store, before the engine. */
let bootPass: Awaited<ReturnType<typeof runActionButtonMigration>> | Error;

before(async () => {
  bootPass = await runActionButtonMigration([]).catch((e: unknown) => e as Error);
  await automationEngine.init();
  // Simulate: an action must never reach real gear from a test. Every rule here
  // is expected to be refused before its action anyway.
  await automationEngine.setSettings({ simulate: true, disarmed: false });
  await automationLog.clear();
});

after(async () => {
  console.warn = realWarn;
  process.off("unhandledRejection", onUnhandled);
  // Retries because the engine stays subscribed to the bus for the life of the
  // process and the automation log writes after the last case returns: a plain
  // rm races it and fails the FILE with ENOTEMPTY while every case passed.
  await fs.rm(TMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

// Item mode always carries the live item's id (pco-live.ts getLive).
const live = (mode: string) => ({ mode, currentItemId: mode === "item" ? "i1" : null, currentItemTitle: null, serviceTimeId: "st1" });

describe("a restored rules file naming prototype members", () => {
  test("the engine loaded it rather than dropping it on the floor", () => {
    // The premise of everything below: if the store had refused the file, the
    // cases would pass with nothing to evaluate.
    const ids = automationEngine.listRules().map((r) => r.id);
    assert.deepEqual(ids.sort(), [
      "rule-bad-action",
      "rule-bad-clock",
      "rule-bad-condition",
      "rule-bad-days",
      "rule-bad-trigger",
      "rule-good",
      "rule-no-action",
      "rule-no-trigger",
      "rule-null-condition",
      "rule-text-confirm",
      "rule-text-flags",
      "rule-text-switch",
      "rule-throws",
    ]);
  });

  test("a rule with no trigger does not stop the start-up pass or init, and is named once", () => {
    assert.ok(!(bootPass instanceof Error), `the start-up Button pass threw: ${errorMessage(bootPass)}`);
    const said = warned.filter((l) => l.includes('rule "no trigger at all" has no usable trigger'));
    assert.equal(said.length, 1, `init said:\n${warned.join("\n")}`);
    const noAction = automationEngine.listRules().find((r) => r.id === "rule-no-action");
    assert.deepEqual(noAction?.action, { id: "", params: {} }, "kept, with a step nothing runs");
  });

  test("a switch, cooldown, once-per-service or confirm stored as text is off, kept as saved, and named once", async () => {
    const said = (name: string, what: string) => warned.filter((l) => l.includes(`rule "${name}" has no usable ${what}`)).length;
    assert.equal(said("switch as text", "switch"), 1, `init said:\n${warned.join("\n")}`);
    assert.equal(said("cooldown and once as text", "cooldown, once per service"), 1, `init said:\n${warned.join("\n")}`);
    const byId = new Map(automationEngine.listRules().map((r) => [r.id, r]));
    assert.equal(byId.get("rule-text-switch")?.enabled, false);
    assert.deepEqual(
      [byId.get("rule-text-flags")?.enabled, byId.get("rule-text-flags")?.cooldownSec, byId.get("rule-text-flags")?.oncePerService],
      [false, 0, false],
    );
    assert.equal(said("confirm as text", "confirm before running"), 1, `init said:\n${warned.join("\n")}`);
    assert.deepEqual([byId.get("rule-text-confirm")?.enabled, byId.get("rule-text-confirm")?.confirmRequired], [false, true]);
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "automation-rules.json"), "utf-8")) as { id: string; enabled: unknown }[];
    assert.equal(onDisk.find((r) => r.id === "rule-text-switch")?.enabled, "false", "the file was rewritten at load");
  });

  test("a broadcast over it does not take the process down", async () => {
    // Only what escapes DURING the broadcast counts — see the note on `escaped`.
    const before = escaped.length;
    // The real bus, the real listener, the real fire-and-forget call. The seed
    // path returns before handleBroadcast's first await, so it needs no wait.
    broadcast("pco:live", live("preservice"));
    broadcast("pco:live", live("item")); // the edge every rule here triggers on
    // Both surviving rules record an outcome; waiting for them is what makes
    // this deterministic rather than a sleep long enough to usually work.
    await until(
      () => automationLog.list().some((e) => e.ruleId === "rule-good") || escaped.length > before,
      "the engine to reach the last rule on pco:live",
    );
    assert.deepEqual(
      escaped.slice(before).map(errorMessage),
      [],
      "a rejection escaped handleBroadcast — on Node's default that is the server exiting",
    );
  });

  test("and every bad rule is REPORTED rather than silently skipped", () => {
    // An operator has to be able to find out why nothing happened.
    const byRule = new Map(automationLog.list().map((e) => [e.ruleId, e]));

    const condition = byRule.get("rule-bad-condition");
    assert.ok(condition, "the condition rule left no trace at all");
    assert.equal(condition.outcome, "condition-not-met");

    const action = byRule.get("rule-bad-action");
    assert.ok(action, "the action rule left no trace at all");
    assert.equal(action.outcome, "failed");
    assert.match(action.detail, /unknown action "__proto__"/);

    assert.equal(byRule.get("rule-null-condition")?.outcome, "condition-not-met");

    // A trigger nothing recognises has no channel, so it is never reached — it
    // leaves no entry, and that is correct rather than a gap: a rule whose
    // trigger does not exist has had nothing happen to it.
    assert.equal(byRule.get("rule-bad-trigger"), undefined);
  });

  test("only the ordinary rule fired: the broken ones before it did not stop it", () => {
    const fired = automationLog.list().filter((e) => e.outcome === "fired" || e.outcome === "simulated");
    assert.deepEqual(
      fired.map((e) => e.ruleId),
      ["rule-good"],
      "a broken rule reached its action, or stopped the rule after it",
    );
  });

  test("the repaired rule is still named after it is saved and the server starts again", async () => {
    // Any save writes the whole list, so the file then holds the repair,
    // `trigger: {id: "", params: {}}`. That must still read as broken, or the
    // rule goes quiet for good after the first save.
    await automationEngine.updateRule("rule-good", { name: "an ordinary rule, renamed" });
    const onDisk = JSON.parse(await fs.readFile(path.join(TMP, "automation-rules.json"), "utf8")) as { id: string; trigger: unknown }[];
    assert.deepEqual(onDisk.find((r) => r.id === "rule-no-trigger")?.trigger, { id: "", params: {} });
    const before = warned.length;
    await automationEngine.init();
    assert.equal(
      warned.slice(before).filter((l) => l.includes('rule "no trigger at all" has no usable trigger')).length,
      1,
      "the restart said nothing about the rule with no trigger",
    );
  });

  test("the rules page lists a step nothing has as needing setup", async () => {
    const res = await callRoute(automationRoutes, "/api/automation/rules");
    const rules = (res.json as { rules: { id: string; issues: { step: string; key: string; message: string; index?: number }[] }[] }).rules;
    const issuesOf = (id: string) => rules.find((r) => r.id === id)?.issues.map((i) => `${i.step}${i.index ?? ""} ${i.message}`);
    assert.deepEqual(issuesOf("rule-no-trigger"), ["trigger Choose a trigger"]);
    assert.deepEqual(issuesOf("rule-no-action"), ["action Choose an action"]);
    assert.deepEqual(issuesOf("rule-null-condition"), ["condition0 Choose a condition"]);
    assert.deepEqual(issuesOf("rule-bad-trigger"), ['trigger "valueOf" is not a trigger this version has']);
    assert.deepEqual(issuesOf("rule-good"), []);
  });

  test("a rule that throws is named once, however many broadcasts it throws on", async () => {
    // From the restart in the case above, which starts the count over.
    const start = warned.length;
    // Entries an earlier case wrote are not this case's: count only the ones it adds.
    const before = new Set(automationLog.list());
    for (const mode of ["preservice", "item", "preservice", "item"]) {
      await automationEngine.__handleBroadcast("pco:live", live(mode), Date.now());
    }
    const said = warned.slice(start).filter((l) => l.includes('rule "trigger that throws" failed: skipped, the other rules still run'));
    assert.equal(said.length, 1, `said:\n${warned.join("\n")}`);
    assert.match(said[0]!, /reading 'threshold'/);
    // And once in the Activity log, where an operator on /automation looks.
    assert.deepEqual(
      automationLog
        .list()
        .filter((e) => e.ruleId === "rule-throws" && !before.has(e))
        .map((e) => [e.outcome, e.detail.replace(/: .*/, "")]),
      [["failed", "skipped, the other rules still run"]],
      "the Activity log does not say the rule was skipped",
    );
    // Kept: a broken rule is reported, never deleted.
    assert.ok(automationEngine.listRules().some((r) => r.id === "rule-throws"));
    await automationLog.whenIdle();
  });

  test("the switch will not turn on a rule the list marks for a step nothing has", async () => {
    // Saves judge a draft without the unknown-step flag, and so did the enable
    // refusal: PATCH {enabled: true} turned on a rule with no trigger, 200, issues [].
    await automationEngine.updateRule("rule-no-trigger", { enabled: false });
    const res = await callRoute(automationRoutes, "/api/automation/rules/rule-no-trigger", {
      method: "PATCH",
      body: { enabled: true },
    });
    const body = res.json as { code?: string; issues?: { step: string; message: string }[] };
    assert.equal(res.status, 409, `the switch turned it on: ${JSON.stringify(body)}`);
    assert.equal(body.code, "invalid-params");
    assert.deepEqual(body.issues?.map((i) => `${i.step} ${i.message}`), ["trigger Choose a trigger"]);
    assert.equal(automationEngine.listRules().find((r) => r.id === "rule-no-trigger")?.enabled, false);
    // A save that changes something else answers with what the list would mark.
    const renamed = await callRoute(automationRoutes, "/api/automation/rules/rule-no-trigger", {
      method: "PATCH",
      body: { name: "no trigger at all, renamed" },
    });
    assert.equal(renamed.status, 200);
    assert.deepEqual(
      (renamed.json as { issues: { step: string; message: string }[] }).issues.map((i) => `${i.step} ${i.message}`),
      ["trigger Choose a trigger"],
      "the save's reply left out what the list marks",
    );
  });

  test("a save asking for enabled: true with other fields is refused while the step is still missing", async () => {
    await automationEngine.updateRule("rule-no-trigger", { enabled: false, name: "no trigger at all" });
    const res = await callRoute(automationRoutes, "/api/automation/rules/rule-no-trigger", {
      method: "PATCH",
      body: { enabled: true, name: "renamed and switched on" },
    });
    const body = res.json as { code?: string; issues?: { step: string; message: string }[] };
    assert.equal(res.status, 409, `a save with another field turned it on: ${JSON.stringify(body)}`);
    assert.equal(body.code, "invalid-params");
    assert.deepEqual(body.issues?.map((i) => `${i.step} ${i.message}`), ["trigger Choose a trigger"]);
    const stored = automationEngine.listRules().find((r) => r.id === "rule-no-trigger");
    assert.deepEqual([stored?.enabled, stored?.name], [false, "no trigger at all"], "a refused save changed the rule");
  });

  test("a save that adds the missing trigger and asks for enabled: true turns it on", async () => {
    await automationEngine.updateRule("rule-no-trigger", { enabled: false });
    const res = await callRoute(automationRoutes, "/api/automation/rules/rule-no-trigger", {
      method: "PATCH",
      body: { enabled: true, trigger: { id: "pco.service-started", params: {} } },
    });
    const body = res.json as { enabled?: boolean; issues?: unknown[] };
    assert.equal(res.status, 200, `the fixing save was refused: ${JSON.stringify(body)}`);
    assert.equal(body.enabled, true);
    assert.deepEqual(body.issues, []);
    assert.equal(automationEngine.listRules().find((r) => r.id === "rule-no-trigger")?.enabled, true);
  });
});

describe("malformed time and day values restored from disk", () => {
  const sunday = Date.parse("2026-07-26T19:00:00Z");

  test("a malformed clock window blocks a triggered rule twice and warns once", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    for (const streaming of [false, true, false, true]) {
      broadcast("obs:status", { connected: true, streaming });
    }
    const outcomes = () => automationLog.list()
      .filter((entry) => entry.ruleId === "rule-bad-clock").map((entry) => entry.outcome);
    await until(() => outcomes().length >= 2, "both OBS starts to reach the restored clock rule");
    assert.deepEqual(outcomes(), ["condition-not-met", "condition-not-met"]);
    assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]), [
      '[automation] Rule "Restored clock rule" (rule-bad-clock) has invalid values for Time is between.',
    ]);
  });

  test("a malformed day list blocks a called rule on Sunday twice and warns once", async (t) => {
    setAppTimeZone("UTC");
    t.after(() => setAppTimeZone(null));
    const warn = t.mock.method(console, "warn", () => {});
    const results = [];
    for (let i = 0; i < 2; i++) {
      results.push(await automationEngine.callByName("restored_days", { caller: "test", now: sunday }));
    }
    assert.deepEqual(results.map((result) => result.status), [409, 409]);
    const outcomes = automationLog.list().filter((entry) => entry.ruleId === "rule-bad-days");
    assert.deepEqual(outcomes.map((entry) => entry.outcome), ["condition-not-met", "condition-not-met"]);
    assert.deepEqual(warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.startsWith("[automation]")), [
      '[automation] Rule "Restored days rule" (rule-bad-days) has invalid values for Day of week is.',
    ]);
  });
});
