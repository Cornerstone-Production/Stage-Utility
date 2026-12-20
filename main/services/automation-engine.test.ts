// Engine tests: the dispatch rules that sit around the pure registries.
//
// Everything here runs through synthetic broadcasts and a recording fake action —
// no sockets, no devices.

import assert from "node:assert/strict";
import { test, describe, beforeEach } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { captureConsole, captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

const DATA = tempDataDir("stage-automation-", { home: true });

const { automationEngine } = await import("./automation-engine.js");
const { automationLog } = await import("./automation-log.js");
const { AUTOMATION_TRIGGERS } = await import("./automation-triggers.js");
const { AUTOMATION_ACTIONS } = await import("./automation-actions.js");
const { automationStore } = await import("./automation-store.js");
const { onceStore } = await import("./automation-once-store.js");

// A trigger that fires on ANY snapshot, ignoring prev entirely. The real triggers
// all carry their own `prev === null` guard, which means they mask whether the
// ENGINE is also seeding correctly. This one strips that cover so the engine's
// guard is tested on its own — it is the last line of defence if a trigger's guard
// is ever refactored away.
AUTOMATION_TRIGGERS["test.always"] = {
  id: "test.always",
  label: "Always (test only)",
  help: "test",
  channel: "pco:live",
  params: [],
  didFire: () => true,
};

// An action with a side effect the tests can count, and one that fails the way a
// baptism action does when the timer is idle. `log.message` cannot show whether
// simulate really stopped the action: it does nothing either way.
const sent: string[] = [];
AUTOMATION_ACTIONS["test.record"] = {
  id: "test.record",
  label: "Record (test only)",
  help: "test",
  params: [],
  run: async (_params, ctx) => {
    if (!ctx.simulate) sent.push("sent");
    return { ok: true, detail: ctx.simulate ? "would send" : "sent" };
  },
};
AUTOMATION_ACTIONS["test.fail"] = {
  id: "test.fail",
  label: "Fail (test only)",
  help: "test",
  params: [],
  run: async () => ({ ok: false, detail: "the timer is idle, so there is no next person" }),
};

AUTOMATION_ACTIONS["test.throws"] = {
  id: "test.throws",
  label: "Throws (test only)",
  help: "test",
  params: [],
  run: async () => {
    throw new Error("kaboom");
  },
};

const NOW = Date.parse("2026-07-26T10:00:00Z");
// Item mode always carries the live item's id (pco-live.ts getLive).
const live = (mode: string) => ({ mode, currentItemId: mode === "item" ? "i1" : null, currentItemTitle: null, serviceTimeId: "st1" });

async function ruleFiringOnServiceStart(over: Record<string, unknown> = {}) {
  const rules = await automationEngine.listRules();
  for (const r of rules) await automationEngine.removeRule(r.id);
  await automationLog.clear();
  const r = await automationEngine.addRule({
    name: "test rule",
    enabled: true,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "log.message", params: { message: "fired" } },
    cooldownSec: 0,
    oncePerService: false,
    ...over,
  });
  return r.id;
}

/** How many log entries record an actual fire (not a suppression)? */
const fires = () => automationLog.list().filter((e) => e.outcome === "fired" || e.outcome === "simulated").length;

describe("dispatch", () => {
  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: true, disarmed: false });
  });

  test("a rule fires on its trigger's edge", async () => {
    await ruleFiringOnServiceStart();
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW); // seeds
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(fires(), 1);
  });

  test("THE RESTART GUARD: the first snapshot after start never fires", async () => {
    await ruleFiringOnServiceStart();
    // Engine restarts mid-service: the very first thing it sees is mode "item".
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW);
    assert.equal(fires(), 0, "seeding must never fire — this is the worst failure mode");
  });

  test("an identical repeated snapshot never fires twice", async () => {
    await ruleFiringOnServiceStart();
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 3000);
    assert.equal(fires(), 1);
  });

  test("a disabled rule never fires", async () => {
    await ruleFiringOnServiceStart({ enabled: false });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(fires(), 0);
  });

  test("panic disarms every rule", async () => {
    await ruleFiringOnServiceStart();
    await automationEngine.setSettings({ disarmed: true });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(fires(), 0);
  });
});

describe("suppression", () => {
  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: true, disarmed: false });
  });

  test("cooldown blocks a second fire and is logged with a reason", async () => {
    await ruleFiringOnServiceStart({ cooldownSec: 60 });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 3000);

    assert.equal(fires(), 1, "the second edge is inside the cooldown");
    const suppressed = automationLog.list().filter((e) => e.outcome === "suppressed");
    assert.equal(suppressed.length, 1);
    assert.match(suppressed[0].detail, /cooldown/i, "the reason must be visible, not silent");
    // Fired at +1000, refused at +3000: 60s less the 2s between them.
    assert.equal(suppressed[0].detail, "cooldown (58s remaining)");
  });

  test("a provider that throws fails its own rule, and the log names why it ran", async () => {
    await ruleFiringOnServiceStart({ action: { id: "test.throws", params: {} } });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    const entries = automationLog.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.outcome, "failed");
    assert.equal(entries[0]!.detail, "kaboom (trigger)");
  });

  test("a rule naming an action that does not exist logs the bare refusal, without a reason suffix", async () => {
    await ruleFiringOnServiceStart({ action: { id: "no.such.action", params: {} } });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    const entries = automationLog.list();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.outcome, "failed");
    assert.equal(entries[0]!.detail, 'unknown action "no.such.action"');
  });

  test("cooldown permits a fire once it has elapsed", async () => {
    await ruleFiringOnServiceStart({ cooldownSec: 10 });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 60_000);
    assert.equal(fires(), 2);
  });

  test("oncePerService fires once across repeated edges in one service", async () => {
    await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0 });
    await automationEngine.setSettings({ simulate: false });
    for (const t of [0, 1000, 2000, 3000]) {
      await automationEngine.__handleBroadcast("pco:live", { ...live("preservice"), serviceTimeId: "st1" }, NOW + t);
      await automationEngine.__handleBroadcast("pco:live", { ...live("item"), serviceTimeId: "st1" }, NOW + t + 500);
    }
    assert.equal(fires(), 1);
  });

  test("oncePerService holds across a restart in the same service", async () => {
    // A mid-service update restarts the server; the cue must not run again.
    await automationEngine.setSettings({ simulate: false });
    const id = await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0, action: { id: "test.record", params: {} } });
    sent.length = 0;
    const st1 = (mode: string) => ({ ...live(mode), serviceTimeId: "st1" });
    await automationEngine.__handleBroadcast("pco:live", st1("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", st1("item"), NOW + 1000);
    assert.deepEqual(sent, ["sent"]);

    await automationEngine.init(); // the restart
    await automationEngine.__handleBroadcast("pco:live", st1("preservice"), NOW + 2000); // seeds
    await automationEngine.__handleBroadcast("pco:live", st1("item"), NOW + 3000);
    assert.deepEqual(sent, ["sent"], "the rule ran a second time in one service after a restart");
    assert.match(automationLog.list()[0]!.detail, /already fired this service/);
    assert.equal(automationLog.list()[0]!.detail, "already fired this service");
    // On disk, not only in the store's cache: what the next process reads.
    const onDisk = JSON.parse(await fs.readFile(path.join(DATA, "automation-once-per-service.json"), "utf8")) as [string, string][];
    assert.ok(onDisk.some(([ruleId]) => ruleId === id), "the once-per-service record was not written");

    // The next service runs it again, and its record replaces this one.
    await automationEngine.__handleBroadcast("pco:live", { ...live("preservice"), serviceTimeId: "st2" }, NOW + 4000);
    await automationEngine.__handleBroadcast("pco:live", { ...live("item"), serviceTimeId: "st2" }, NOW + 5000);
    assert.deepEqual(sent, ["sent", "sent"]);
    // One entry per rule that still exists: this rule's, now the next service's.
    const after = JSON.parse(await fs.readFile(path.join(DATA, "automation-once-per-service.json"), "utf8")) as [string, string][];
    assert.deepEqual(after.map(([ruleId]) => ruleId), [id], "records of deleted rules, or a second one for this rule, were kept");
    assert.match(after[0]![1], /st2/);
  });

  test("an unreadable once-per-service record is skipped and named, and boot and the next run go on", async (t) => {
    const file = path.join(DATA, "automation-once-per-service.json");
    const warns: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warns.push(a.map(String).join(" ")));
    // Valid JSON that is not a list (DataStore moves that file aside and logs it,
    // so the engine has nothing to skip), then a list holding things that are not pairs.
    const lines = (n: number) => [`[automation] once-per-service record: ${n} unreadable entries skipped; those rules may run again this service`];
    for (const [raw, said] of [['{"rule": "st1"}', []], ['[null, 7, ["only-one"], ["kept", "st1"]]', lines(3)]] as const) {
      warns.length = 0;
      await fs.writeFile(file, raw);
      await onceStore.reload();
      await automationEngine.init();
      await automationEngine.setSettings({ simulate: false });
      assert.deepEqual(
        warns.filter((w) => w.includes("once-per-service record")),
        said,
        `nothing named the bad record ${raw}`,
      );
      await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0, action: { id: "test.record", params: {} } });
      sent.length = 0;
      await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
      await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
      assert.deepEqual(sent, ["sent"], `the rule did not run over ${raw}`);
      const onDisk = JSON.parse(await fs.readFile(file, "utf8")) as unknown[];
      assert.ok(Array.isArray(onDisk) && onDisk.every((e) => Array.isArray(e) && e.length === 2), `left ${JSON.stringify(onDisk)}`);
    }
  });

  test("a simulated run does not use up the once-per-service run", async (t) => {
    const logs: string[] = [];
    t.mock.method(console, "log", (...a: unknown[]) => void logs.push(a.map(String).join(" ")));
    await ruleFiringOnServiceStart({ name: "once rule", oncePerService: true, cooldownSec: 0, action: { id: "test.record", params: {} } });
    sent.length = 0;
    await automationEngine.setSettings({ simulate: true });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(sent.length, 0, "simulate must not send");
    assert.equal(fires(), 1, "the simulated run is still logged");
    assert.deepEqual(
      logs.filter((l) => l.includes("ran simulated")),
      ['[automation] rule "once rule" ran simulated: not counted against once per service'],
    );
    await automationEngine.setSettings({ simulate: false });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 3000);
    assert.equal(sent.length, 1, "the real run must still happen in the same service");
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW + 4000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 5000);
    assert.equal(sent.length, 1, "and the real run uses it up");
  });

  test("a failed real run still uses up the once-per-service run", async () => {
    await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0, action: { id: "test.fail", params: {} } });
    await automationEngine.setSettings({ simulate: false });
    for (const t of [0, 2000]) {
      await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW + t);
      await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + t + 1000);
    }
    assert.equal(automationLog.list().filter((e) => e.outcome === "failed").length, 1, "a failed real run repeated");
  });

  test("oncePerService fires again for a different service", async () => {
    await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0 });
    await automationEngine.__handleBroadcast("pco:live", { ...live("preservice"), serviceTimeId: "st1" }, NOW);
    await automationEngine.__handleBroadcast("pco:live", { ...live("item"), serviceTimeId: "st1" }, NOW + 1000);
    await automationEngine.__handleBroadcast("pco:live", { ...live("preservice"), serviceTimeId: "st2" }, NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", { ...live("item"), serviceTimeId: "st2" }, NOW + 3000);
    assert.equal(fires(), 2);
  });

  test("oncePerService does not run again in a service reopened after another was seen", async () => {
    // A service can be reopened inside ten minutes of its end (docs/automation.md).
    // Pruning the record on the first reading of the next service let the rule
    // run a second time in the one that came back.
    await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0 });
    await automationEngine.setSettings({ simulate: false });
    const at = (mode: string, serviceTimeId: string) => ({ ...live(mode), serviceTimeId });
    await automationEngine.__handleBroadcast("pco:live", at("preservice", "st1"), NOW);
    await automationEngine.__handleBroadcast("pco:live", at("item", "st1"), NOW + 1000);
    await automationEngine.__handleBroadcast("pco:live", at("preservice", "st2"), NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", at("preservice", "st1"), NOW + 3000);
    await automationEngine.__handleBroadcast("pco:live", at("item", "st1"), NOW + 4000);
    assert.equal(fires(), 1, "the rule ran twice in a service that reopened");
  });

  test("removing a once-per-service rule drops its record", async () => {
    const id = await ruleFiringOnServiceStart({ oncePerService: true, cooldownSec: 0 });
    await automationEngine.setSettings({ simulate: false });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    const file = path.join(DATA, "automation-once-per-service.json");
    const before = JSON.parse(await fs.readFile(file, "utf8")) as [string, string][];
    assert.deepEqual(before.map(([ruleId]) => ruleId), [id]);
    await automationEngine.removeRule(id);
    const after = JSON.parse(await fs.readFile(file, "utf8")) as [string, string][];
    assert.deepEqual(after, [], "the removed rule's once-per-service record was kept");
  });

  test("a once-per-service record that will not save is in the Activity log and on /log", async (t) => {
    // The action has gone ahead, so the failure goes to the operator, not back
    // to a caller. It used to be a console line only.
    await ruleFiringOnServiceStart({ name: "once rule", oncePerService: true, cooldownSec: 0 });
    await automationEngine.setSettings({ simulate: false });
    t.mock.method(onceStore, "update", async () => {
      throw new Error("ENOSPC: no space left on device");
    });
    const warns: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warns.push(a.map(String).join(" ")));
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    const said = "ran, but could not save that it ran this service; a restart before it ends could run it again: ENOSPC: no space left on device";
    assert.deepEqual(
      automationLog
        .list()
        .filter((e) => e.outcome === "failed")
        .map((e) => e.detail),
      [said],
      "the Activity log does not say the record was not saved",
    );
    assert.deepEqual(
      warns.filter((w) => w.startsWith("[automation]")),
      [`[automation] rule "once rule" failed: ${said}`],
    );
    assert.equal(fires(), 1, "the rule did not run");
  });

  test("a failed condition is logged rather than silently dropped", async () => {
    await ruleFiringOnServiceStart({
      conditions: [{ id: "service.type-is", params: { serviceTypeId: "nope" } }],
    });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(fires(), 0);
    assert.ok(automationLog.list().some((e) => e.outcome === "condition-not-met"));
  });
});

describe("a pass reads the rules and the disarm switch live, not from its start", () => {
  // Rule A's action is held open; whatever happens to rule B while it is held must
  // be what B obeys when the pass reaches it. The pass used to walk the list and
  // the disarm flag as they stood when it started, so B still sent.
  let release: () => void = () => {};
  let held: Promise<void> = Promise.resolve();
  AUTOMATION_ACTIONS["test.held"] = {
    id: "test.held",
    label: "Held (test only)",
    help: "test",
    params: [],
    run: async () => {
      sent.push("A");
      await held;
      return { ok: true, detail: "sent" };
    },
  };

  /** Rules A (held) and B (records), both on every pco:live snapshot, and a pass started over them. */
  async function passHeldInA(): Promise<{ b: string; pass: Promise<void> }> {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
    sent.length = 0;
    const rule = (name: string, action: string) => ({
      name,
      enabled: true,
      trigger: { id: "test.always", params: {} },
      conditions: [],
      action: { id: action, params: {} },
      cooldownSec: 0,
      oncePerService: false,
    });
    await automationEngine.addRule(rule("A", "test.held"));
    const b = await automationEngine.addRule(rule("B", "test.record"));
    held = new Promise((resolve) => (release = resolve));
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW); // seeds
    const pass = automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    // Until A's action is running, so the change below lands inside the pass.
    while (!sent.includes("A")) await new Promise((r) => setImmediate(r));
    return { b: b.id, pass };
  }

  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: false, disarmed: false });
  });

  test("disarmed during the pass: B does not send", async () => {
    const { pass } = await passHeldInA();
    await automationEngine.setSettings({ disarmed: true });
    release();
    await pass;
    assert.deepEqual(sent, ["A"]);
  });

  test("B switched off during the pass: B does not send", async () => {
    const { b, pass } = await passHeldInA();
    await automationEngine.updateRule(b, { enabled: false });
    release();
    await pass;
    assert.deepEqual(sent, ["A"]);
  });

  test("B deleted during the pass: B does not send", async () => {
    const { b, pass } = await passHeldInA();
    await automationEngine.removeRule(b);
    release();
    await pass;
    assert.deepEqual(sent, ["A"]);
  });

  test("and with nothing changed, B sends after A", async () => {
    const { pass } = await passHeldInA();
    release();
    await pass;
    assert.deepEqual(sent, ["A", "sent"]);
  });
});

describe("the activity log bounds and cleans what it keeps", () => {
  AUTOMATION_ACTIONS["test.unreachable"] = {
    id: "test.unreachable",
    label: "Unreachable (test only)",
    help: "test",
    params: [],
    run: async () => ({ ok: false, detail: `connect ECONNREFUSED 10.0.0.5:8000\n[forged] line ${"x".repeat(5000)}` }),
  };

  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: false, disarmed: false });
  });

  test("a rule name and a device's error are one capped line with no address", async () => {
    await ruleFiringOnServiceStart({
      name: `Projectors\n${"n".repeat(5000)}`,
      action: { id: "test.unreachable", params: {} },
    });
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    const entry = automationLog.list()[0]!;
    assert.equal(entry.outcome, "failed");
    assert.ok(!entry.detail.includes("10.0.0.5"), entry.detail.slice(0, 80));
    assert.ok(!/[\n\r]/.test(entry.detail) && !/[\n\r]/.test(entry.ruleName), "a newline was stored");
    assert.ok(entry.detail.length <= 501 && entry.ruleName.length <= 201, `detail ${entry.detail.length}, name ${entry.ruleName.length}`);
    assert.match(entry.detail, /^connect ECONNREFUSED <address>/);
  });
});

describe("disarm when its save fails", () => {
  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: false, disarmed: false });
  });

  test("stays disarmed, refuses the next fire, and hands the failure back", async (t) => {
    await ruleFiringOnServiceStart({ action: { id: "test.record", params: {} } });
    sent.length = 0;
    t.mock.method(automationStore, "saveSettings", async () => {
      throw new Error("ENOSPC: no space left on device");
    });
    await assert.rejects(automationEngine.setSettings({ disarmed: true }), /ENOSPC/);
    assert.equal(automationEngine.getSettings().disarmed, true, "a failed save left automation armed");
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.deepEqual(sent, [], "a rule fired after disarm");
    // Arming waits for its save, so a failed one leaves it disarmed.
    await assert.rejects(automationEngine.setSettings({ disarmed: false }), /ENOSPC/);
    assert.equal(automationEngine.getSettings().disarmed, true, "a failed save re-armed automation");
  });

  /** saveSettings held until `release()`, then the real one. */
  function holdSaves(t: import("node:test").TestContext): { release: () => void; calls: () => number } {
    const real = automationStore.saveSettings.bind(automationStore);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const m = t.mock.method(automationStore, "saveSettings", async (patch: Parameters<typeof real>[0]) => {
      await gate;
      return real(patch);
    });
    return { release, calls: () => m.mock.callCount() };
  }

  test("a disarm takes effect before a slow save lands", async (t) => {
    await ruleFiringOnServiceStart({ action: { id: "test.record", params: {} } });
    sent.length = 0;
    const saves = holdSaves(t);
    const disarming = automationEngine.setSettings({ disarmed: true });
    assert.equal(automationEngine.getSettings().disarmed, true, "disarm waited for its save");
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.deepEqual(sent, [], "a rule fired while the disarm was being saved");
    saves.release();
    await disarming;
    assert.equal(automationEngine.getSettings().disarmed, true);
  });

  test("an arm whose save fails leaves an unsaved disarm owed, so the next save neither re-arms nor drops it", async (t) => {
    // Likewise simulate-on. Without this, the failed arm cancelled the owed
    // disarm when it was asked, and the next save that worked put memory back to
    // what was on disk: armed, though nothing armed had ever been saved.
    await automationEngine.setSettings({ simulate: true, disarmed: false });
    const real = automationStore.saveSettings.bind(automationStore);
    let failing = true;
    t.mock.method(automationStore, "saveSettings", async (patch: Parameters<typeof real>[0]) => {
      if (failing) throw new Error("disk full");
      return real(patch);
    });
    await assert.rejects(automationEngine.setSettings({ disarmed: true }));
    await assert.rejects(automationEngine.setSettings({ disarmed: false }));
    assert.equal(automationEngine.getSettings().disarmed, true, "a failed arm armed");
    failing = false;
    await automationEngine.setSettings({ simulate: false });
    assert.equal(automationEngine.getSettings().disarmed, true, "the next save re-armed after a failed arm");
    assert.equal((await automationStore.loadSettings()).disarmed, true, "the next save did not write the owed disarm");
    // And an arm that does save, does arm.
    await automationEngine.setSettings({ disarmed: false });
    assert.equal(automationEngine.getSettings().disarmed, false);
    assert.equal((await automationStore.loadSettings()).disarmed, false);
  });

  test("a disarm asked again while an arm is being saved wins when the arm lands", async (t) => {
    await automationEngine.setSettings({ simulate: true, disarmed: false });
    // A disarm whose save failed, so it is owed when the arm starts.
    const failOnce = t.mock.method(automationStore, "saveSettings", async () => {
      throw new Error("disk full");
    });
    await assert.rejects(automationEngine.setSettings({ disarmed: true }));
    failOnce.mock.restore();
    const saves = holdSaves(t);
    const arming = automationEngine.setSettings({ disarmed: false });
    while (saves.calls() < 1) await new Promise((r) => setImmediate(r));
    const disarming = automationEngine.setSettings({ disarmed: true });
    saves.release();
    await arming;
    assert.equal(automationEngine.getSettings().disarmed, true, "the arm landing cancelled the disarm asked after it");
    await disarming;
    assert.equal(automationEngine.getSettings().disarmed, true);
    assert.equal((await automationStore.loadSettings()).disarmed, true);
  });

  test("overlapping saves lose nothing, and memory never re-arms in between", async (t) => {
    await automationEngine.setSettings({ simulate: true, disarmed: false });
    const saves = holdSaves(t);
    const leaveSimulate = automationEngine.setSettings({ simulate: false });
    // After that save has started, so it does not carry the disarm.
    while (saves.calls() < 1) await new Promise((r) => setImmediate(r));
    const disarm = automationEngine.setSettings({ disarmed: true });
    assert.equal(automationEngine.getSettings().disarmed, true);
    saves.release();
    await leaveSimulate;
    assert.equal(automationEngine.getSettings().disarmed, true, "memory re-armed when the first save answered");
    await disarm;
    assert.deepEqual(automationEngine.getSettings(), { simulate: false, disarmed: true });
    const disk = await automationStore.loadSettings();
    assert.deepEqual({ simulate: disk.simulate, disarmed: disk.disarmed }, { simulate: false, disarmed: true });
  });

  test("and the next save that works writes the disarm rather than undoing it", async (t) => {
    const save = t.mock.method(automationStore, "saveSettings", async () => {
      throw new Error("ENOSPC: no space left on device");
    });
    await assert.rejects(automationEngine.setSettings({ disarmed: true }), /ENOSPC/);
    save.mock.restore();
    await automationEngine.setSettings({ simulate: false });
    assert.equal(automationEngine.getSettings().disarmed, true, "an unrelated save re-armed automation");
    assert.equal((await automationStore.loadSettings()).disarmed, true, "the disarm never reached the disk");
  });
});

describe("the engine seeds independently of the triggers", () => {
  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: true, disarmed: false });
  });

  test("the first snapshot on a channel never fires, even for a trigger with no guard of its own", async () => {
    await ruleFiringOnServiceStart({ trigger: { id: "test.always", params: {} } });
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW);
    assert.equal(fires(), 0, "the engine must seed without evaluating — not rely on triggers to refuse");
  });

  test("but it does fire on the SECOND snapshot", async () => {
    await ruleFiringOnServiceStart({ trigger: { id: "test.always", params: {} } });
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(fires(), 1, "seeding must not disable the channel permanently");
  });
});

describe("simulate and test-fire", () => {
  beforeEach(async () => {
    await automationEngine.init();
  });

  test("simulate records the action as simulated, never as fired", async () => {
    await automationEngine.setSettings({ simulate: true, disarmed: false });
    await ruleFiringOnServiceStart();
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(automationLog.list()[0].outcome, "simulated");
  });
});

describe("run by hand", () => {
  beforeEach(async () => {
    await automationEngine.init();
    await automationEngine.setSettings({ simulate: false, disarmed: false });
    sent.length = 0;
  });

  const rec = (over: Record<string, unknown> = {}) =>
    ruleFiringOnServiceStart({ action: { id: "test.record", params: {} }, ...over });
  const run = (id: string, o: { confirmed?: boolean; caller?: string } = {}) =>
    automationEngine.runNow(id, { caller: o.caller ?? "console", confirmed: o.confirmed });

  test("fires while its conditions fail, inside its cooldown, and when disabled", async () => {
    const id = await rec({
      enabled: false,
      cooldownSec: 3600,
      conditions: [{ id: "service.type-is", params: { serviceTypeId: "nope" } }],
    });
    const first = await run(id);
    assert.deepEqual(first, { status: 200, body: { outcome: "fired", detail: "sent" } });
    const second = await run(id); // the first run's cooldown does not stop a second by hand
    assert.equal(second.status, 200);
    assert.equal(sent.length, 2);
  });

  test("fires after oncePerService has been used, and does not use it up", async () => {
    const id = await rec({ oncePerService: true, cooldownSec: 0 });
    // The service key comes from the bus, so a snapshot has to have flowed
    // before the manual run for there to be a key to (wrongly) mark.
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await run(id);
    assert.equal(sent.length, 1);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(sent.length, 2, "the manual run did not consume the once-per-service fire");
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW + 2000);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 3000);
    assert.equal(sent.length, 2, "the automatic fire did consume it");
    await run(id);
    assert.equal(sent.length, 3, "and a manual run is still allowed after that");
  });

  test("is refused while disarmed, and nothing runs", async () => {
    const id = await rec();
    await automationEngine.setSettings({ disarmed: true });
    const r = await run(id);
    assert.equal(r.status, 409);
    assert.match((r.body as { error: string }).error, /disarmed/i);
    assert.equal(sent.length, 0);
  });

  test("simulate answers simulated and the action sends nothing", async () => {
    const id = await rec();
    await automationEngine.setSettings({ simulate: true });
    const r = await run(id);
    assert.deepEqual(r, { status: 200, body: { outcome: "simulated", detail: "would send" } });
    assert.equal(sent.length, 0);
    assert.equal(automationLog.list()[0].outcome, "simulated");
  });

  test("sets lastFiredAt: an automatic fire inside the cooldown is suppressed", async () => {
    const id = await rec({ cooldownSec: 3600 });
    await run(id);
    sent.length = 0;
    await automationEngine.__handleBroadcast("pco:live", live("preservice"), NOW);
    await automationEngine.__handleBroadcast("pco:live", live("item"), NOW + 1000);
    assert.equal(sent.length, 0);
    assert.ok(automationLog.list().some((e) => e.outcome === "suppressed" && /cooldown/i.test(e.detail)));
  });

  test("a confirm rule is refused 428 without confirmed, and runs with it", async () => {
    const id = await rec({ confirmRequired: true });
    const refused = await run(id);
    assert.equal(refused.status, 428);
    assert.equal(sent.length, 0);
    const done = await run(id, { confirmed: true });
    assert.equal(done.status, 200);
    assert.equal(sent.length, 1);
  });

  test("the log entry says it was manual and who ran it", async () => {
    const id = await rec();
    await run(id, { caller: "console" });
    const e = automationLog.list()[0];
    assert.equal(e.outcome, "fired");
    assert.equal(e.caller, "console");
    assert.match(e.detail, /\(manual\)/);
  });

  test("a failing action returns its own reason", async () => {
    const id = await rec({ action: { id: "test.fail", params: {} } });
    const r = await run(id);
    assert.deepEqual(r, {
      status: 200,
      body: { outcome: "failed", detail: "the timer is idle, so there is no next person" },
    });
    assert.equal(automationLog.list()[0].outcome, "failed");
  });

  test("an unknown rule is 404", async () => {
    assert.equal((await run("nope")).status, 404);
  });

  test("the server log names the rule, the caller and the outcome, scrubbed", async () => {
    const id = await rec({ name: "Doors\nforged line" });
    const lines = await captureConsoleDuringAsync(["log"], () => run(id, { caller: "ha token" }));
    const mine = lines.filter((l) => l.startsWith("[automation]") && l.includes("run by hand"));
    assert.equal(mine.length, 1);
    assert.match(mine[0], /from ha token: fired/);
    assert.ok(!mine[0].includes("\n"), "a newline in the rule name must not split the log line");
  });
});

// Rule edits used to save and broadcast silently, so an operator who lost 300
// rules in one evening had nothing to read on /log. One line per add, update
// and remove, tagged [automation].
describe("rule edits are logged", () => {
  let lines: string[] = [];

  beforeEach(async (t) => {
    await automationEngine.init();
    lines = captureConsole(t, "log");
  });

  const matching = (re: RegExp) => lines.filter((l) => re.test(l));

  test("add, update and remove each emit exactly one [automation] line", async () => {
    const id = await ruleFiringOnServiceStart({ name: "front wash" });
    assert.deepEqual(
      matching(/^\[automation\] rule added /),
      [`[automation] rule added "front wash" (${id})`],
      "adding a rule logged nothing, or logged more than once",
    );

    lines.length = 0;
    await automationEngine.updateRule(id, { name: "front wash 2" });
    assert.deepEqual(
      matching(/^\[automation\] rule updated /),
      [`[automation] rule updated "front wash 2" (${id})`],
      "updating a rule logged nothing, or logged more than once",
    );

    lines.length = 0;
    await automationEngine.removeRule(id);
    assert.deepEqual(
      matching(/^\[automation\] rule removed /),
      [`[automation] rule removed "front wash 2" (${id})`],
      "removing a rule logged nothing — the name must be captured before the filter",
    );
  });

  test("a cue's name is logged when it is made, and when it changes or goes", async () => {
    const made = await automationEngine.addRule({
      name: "Reset",
      enabled: true,
      trigger: { id: "call.by-name", params: { name: "Stage_Reset" } },
      conditions: [],
      action: { id: "log.message", params: { message: "x" } },
      cooldownSec: 2,
      oncePerService: false,
    });
    assert.deepEqual(matching(/as cue /), [`[automation] rule added "Reset" (${made.id}) as cue "stage_reset"`]);

    lines.length = 0;
    await automationEngine.updateRule(made.id, { trigger: { id: "call.by-name", params: { name: "stage_reset_two" } } });
    assert.deepEqual(matching(/^\[automation\] cue /), [`[automation] cue "stage_reset" is now "stage_reset_two" (rule "Reset")`]);

    lines.length = 0;
    await automationEngine.updateRule(made.id, { trigger: { id: "pco.service-started", params: {} } });
    assert.deepEqual(matching(/^\[automation\] cue /), [`[automation] cue "stage_reset_two" is no longer a cue (rule "Reset")`]);

    lines.length = 0;
    await automationEngine.updateRule(made.id, { name: "Reset 2" });
    assert.deepEqual(matching(/^\[automation\] cue /), [], "a rule that is not a cue logged a cue line");
    await automationEngine.removeRule(made.id);
  });
});
