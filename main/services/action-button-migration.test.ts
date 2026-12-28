// The Run an action Button pass, run through its real callers and against the real engine.
//
// view-import.test.ts asserts the rules STORE after an import, which stayed green while the
// running engine never heard of the new command: the press 404'd and the engine's next
// save wrote the store back without it. These tests ask the engine.

import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";

import type { View } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("action-button-migration-", { home: true });

const { viewsStore } = await import("./views-store.js");
const { automationStore } = await import("./automation-store.js");
const { automationEngine } = await import("./automation-engine.js");
const { applyViewBundle } = await import("./view-import.js");
const { planActionButtonMigration, runActionButtonMigration, liveRulesDeps } = await import("./action-button-migration.js");
const { stageController } = await import("./stage-controller.js");

const actionButton = (config: Record<string, unknown>) => ({ id: "o-1", x: 0.1, y: 0.1, w: 0.2, h: 0.1, z: 1, config: { type: "action-button", ...config } });
const view = (objects: unknown[]): View =>
  ({ id: "view-1", name: "Booth", kind: "custom", createdAt: 0, layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects } }) as unknown as View;
const bundle = (objects: unknown[]) => ({
  kind: "stage-utility-view", version: 1, appVersion: "1.0.0", createdAt: "2026-08-17T00:00:00.000Z", source: { server: "Elsewhere" },
  views: [view(objects)],
  sideData: { slots: {}, notes: {}, serviceCueLayouts: [] }, targets: { osc: [], rosstalk: [] }, images: {},
});

describe("an imported Run an action Button, with the engine running", () => {
  test("its command is in the engine, a press resolves, and the next rule edit keeps it", async () => {
    await automationStore.saveRules([]);
    await viewsStore.save([] as never);
    await automationEngine.init();
    await applyViewBundle(bundle([actionButton({ actionId: "obs.record", params: { mode: "toggle" }, label: "Record" })]));

    assert.ok(
      automationEngine.listRules().some((r) => r.trigger.params.name === "btn_record"),
      "the imported Button's rule is on disk but not in the running engine",
    );
    const pressed = await automationEngine.callByName("btn_record", { caller: "test" });
    assert.notEqual(pressed.status, 404, JSON.stringify(pressed.body));

    await automationEngine.addRule({
      name: "Other", enabled: false, trigger: { id: "call.by-name", params: { name: "other_cue" } },
      conditions: [], action: { id: "log.message", params: { message: "x" } }, cooldownSec: 0, oncePerService: false,
    } as never);
    const names = (await automationStore.loadRules()).map((r) => r.trigger.params.name);
    assert.ok(names.includes("btn_record"), `an unrelated edit erased the command: ${JSON.stringify(names)}`);
  });
});

describe("a stored Run an action Button that cannot be converted", () => {
  const label = () => undefined;
  for (const [what, config] of [
    ["no action id", { label: "Go" }],
    ["a non-string action id", { actionId: 7, label: "Go" }],
    ["an empty action id (1.27's default)", { actionId: "", params: {}, label: "Action" }],
  ] as const) {
    test(`${what} is left alone and counted, never thrown on, and makes no nameless rule`, () => {
      const plan = planActionButtonMigration([view([actionButton(config)])], [], label);
      assert.equal(plan.count, 0);
      assert.equal(plan.unconfigured, 1);
      assert.deepEqual(plan.rules, []);
      assert.equal((plan.views[0]!.layout!.objects[0]!.config as { type: string }).type, "action-button");
    });
  }

  test("the run says so on the log", async (t) => {
    const { runActionButtonMigration } = await import("./action-button-migration.js");
    const said = recordConsole(t);
    const run = await runActionButtonMigration([view([actionButton({ actionId: "", params: {}, label: "Action" })])]);
    assert.equal(run.failure, null);
    const lines = said.text("warn");
    assert.ok(lines.some((l) => l.startsWith("[automation]") && l.includes("no action chosen")), JSON.stringify(lines));
  });
});

describe("a layout with a container and no Run an action Button", () => {
  test("the plan hands back the same views array, which the caller reads as nothing to save", () => {
    const clock = { id: "c-1", x: 0, y: 0, w: 0.1, h: 0.1, z: 1, config: { type: "clock" } };
    const group = { id: "g-1", x: 0, y: 0, w: 1, h: 1, z: 1, config: { type: "container" }, children: [clock, { ...clock, id: "c-2" }] };
    const views = [view([group, { ...clock, id: "c-3" }])];
    const plan = planActionButtonMigration(views, [], () => undefined);
    assert.equal(plan.views, views);
    assert.equal(plan.count, 0);
  });
});

describe("deleting a command that Buttons still press", () => {
  test("the log names the command and how many Buttons still name it", async (t) => {
    await automationStore.saveRules([]);
    await automationEngine.init();
    const rule = await automationEngine.addRule({
      name: "Record", enabled: true, trigger: { id: "call.by-name", params: { name: "btn_record" } },
      conditions: [], action: { id: "log.message", params: { message: "x" } }, cooldownSec: 0, oncePerService: false,
    } as never);
    const button = (id: string) => ({ id, x: 0, y: 0, w: 0.1, h: 0.1, z: 1, config: { type: "cue-button", cue: "btn_record", label: "Rec" } });
    const held = stageController as unknown as { state: { views: View[] } };
    held.state = { ...held.state, views: [view([button("a"), button("b")])] };
    const said = recordConsole(t);
    await automationEngine.removeRule(rule.id);
    assert.deepEqual(said.text("log").filter((l) => l.includes("rule removed")), [
      `[automation] rule removed "Record" (${rule.id}) as cue "btn_record", 2 Buttons still name it`,
    ]);
  });
});

describe("a rules write that fails on the Nth rule, with the engine running", () => {
  const buttons = [1, 2, 3].map((n) => ({ ...actionButton({ actionId: "obs.record", params: {}, label: `Go ${n}` }), id: `o-${n}` }));

  test("reports the rules that landed, and a retry leaves each Button's rule exactly once", async () => {
    await automationStore.saveRules([]);
    await viewsStore.save([] as never);
    await automationEngine.init();
    const real = automationEngine.addRule.bind(automationEngine);
    let calls = 0;
    const spy = mock.method(automationEngine, "addRule", async (rule: Parameters<typeof real>[0]) => {
      if (++calls === 2) throw new Error("disk full");
      return real(rule);
    });
    const first = await runActionButtonMigration([view(buttons)], { deps: await liveRulesDeps() });
    spy.mock.restore();

    assert.equal(first.rulesWritten, 1, "one rule landed before the failure, and the run reported none");
    assert.equal(first.cuesWritten.length, 1);
    assert.match(first.failure ?? "", /only 1 of 3 cues could be saved/);
    assert.match(first.failure ?? "", new RegExp(first.cuesWritten[0]!));
    assert.equal(automationEngine.listRules().length, 1);

    const retry = await runActionButtonMigration([view(buttons)], { deps: await liveRulesDeps() });
    assert.equal(retry.failure, null);
    assert.equal(retry.rulesWritten, 2, "the retry writes only the two that are missing");
    const owned = automationEngine.listRules().map((r) => `${r.ownedBy?.viewId}/${r.ownedBy?.objectId}`).sort();
    assert.deepEqual(owned, ["view-1/o-1", "view-1/o-2", "view-1/o-3"]);
  });
});

describe("two passes over the same Buttons at once, with the engine running", () => {
  test("each Button ends with one rule, and neither pass fails on the other's cue name", async () => {
    await automationStore.saveRules([]);
    await viewsStore.save([] as never);
    await automationEngine.init();
    const buttons = [1, 2].map((n) => ({ ...actionButton({ actionId: "obs.record", params: {}, label: `Twice ${n}` }), id: `t-${n}` }));
    const [a, b] = await Promise.all([
      runActionButtonMigration([view(buttons)], { deps: await liveRulesDeps() }),
      runActionButtonMigration([view(buttons)], { onImport: true, deps: await liveRulesDeps() }),
    ]);
    assert.equal(a.failure, null);
    assert.equal(b.failure, null, "the second pass planned from a snapshot the first had not yet written");
    const owned = automationEngine.listRules().map((r) => `${r.ownedBy?.viewId}/${r.ownedBy?.objectId}`).sort();
    assert.deepEqual(owned, ["view-1/t-1", "view-1/t-2"]);
    assert.equal(a.rulesWritten + b.rulesWritten, 2);
  });
});
