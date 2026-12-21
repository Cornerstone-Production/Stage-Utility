// The action is the only piece that writes a signal, so this is where the
// hold-on-failure guarantee is enforced end to end: every refusal path must leave
// the previous value standing and record why.

import assert from "node:assert/strict";
import { describe, it, before, beforeEach } from "node:test";

import type { TeamMemberDTO } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-signal-action-", { home: true });

const { AUTOMATION_ACTIONS } = await import("./automation-actions.js");
const { signalStore } = await import("./signal-store.js");
const { stageController } = await import("./stage-controller.js");
const { automationEngine } = await import("./automation-engine.js");

const action = () => AUTOMATION_ACTIONS["companion.signal-from-roster"];

const m = (name: string, notes: string | null, teamPositionName = "Vocals"): TeamMemberDTO => ({
  id: name, name, personId: name, photoUrl: null,
  teamPositionName, teamName: "Band", status: "C", notes,
});

function setRoster(members: TeamMemberDTO[]): void {
  (stageController as unknown as { teamMembers: TeamMemberDTO[] }).teamMembers = members;
}

const ROWS = JSON.stringify({ "1": "Vox 1", "2": "Vox 2", "4": "31.Vox 4" });
const params = (over: Record<string, unknown> = {}) => ({
  signal: "dante-tb", marker: "TB", position: "Vocals", rows: ROWS, ...over,
});

before(async () => {
  await signalStore.init();
});

beforeEach(() => {
  setRoster([]);
});

describe("companion.signal-from-roster", () => {
  it("publishes the exact string the operator typed", async () => {
    setRoster([m("A", "1"), m("B", "4 TB")]);
    const r = await action().run(params(), { simulate: false });
    assert.equal(r.ok, true);
    // Exactly what was typed, prefix and all — no template generated it.
    assert.equal(signalStore.all()["dante-tb"].value, "31.Vox 4");
    assert.match(r.detail, /B, slot 4/);
  });

  it("holds the previous value when nobody is marked", async () => {
    setRoster([m("A", "1"), m("B", "4 TB")]);
    await action().run(params(), { simulate: false });
    setRoster([m("A", "1"), m("B", "4")]);
    const r = await action().run(params(), { simulate: false });
    assert.equal(r.ok, false);
    assert.equal(signalStore.all()["dante-tb"].value, "31.Vox 4", "route must survive");
    assert.match(signalStore.all()["dante-tb"].error ?? "", /nobody/);
  });

  it("holds the previous value when two people are marked", async () => {
    setRoster([m("B", "4 TB")]);
    await action().run(params(), { simulate: false });
    setRoster([m("A", "1 TB"), m("B", "4 TB")]);
    const r = await action().run(params(), { simulate: false });
    assert.equal(r.ok, false);
    assert.equal(signalStore.all()["dante-tb"].value, "31.Vox 4");
    assert.match(signalStore.all()["dante-tb"].error ?? "", /two or more/);
  });

  it("holds when the matched slot has no row, and names the slot", async () => {
    setRoster([m("B", "4 TB")]);
    await action().run(params(), { simulate: false });
    setRoster([m("C", "3 TB")]);
    const r = await action().run(params(), { simulate: false });
    assert.equal(r.ok, false);
    assert.match(r.detail, /slot 3/);
    assert.equal(signalStore.all()["dante-tb"].value, "31.Vox 4");
  });

  it("writes nothing in simulate mode", async () => {
    setRoster([m("B", "2 TB")]);
    const before = signalStore.all()["sim-only"];
    const r = await action().run(params({ signal: "sim-only" }), { simulate: true });
    assert.equal(r.ok, true);
    assert.match(r.detail, /SIMULATED/);
    assert.equal(signalStore.all()["sim-only"], before);
  });

  it("refuses without a signal name rather than writing an empty key", async () => {
    setRoster([m("B", "2 TB")]);
    const r = await action().run(params({ signal: "  " }), { simulate: false });
    assert.equal(r.ok, false);
  });

  it("treats a malformed rows table as empty rather than throwing", async () => {
    setRoster([m("B", "2 TB")]);
    for (const rows of ["not json", "[1,2,3]", "", null]) {
      const r = await action().run(params({ signal: "bad-rows", rows }), { simulate: false });
      assert.equal(r.ok, false, `rows=${JSON.stringify(rows)}`);
    }
  });

  it("never throws, whatever it is handed", async () => {
    setRoster(undefined as never);
    const r = await action().run(params(), { simulate: false });
    assert.equal(r.ok, false);
  });
});

// A signal is Companion's to act on: one left behind by a rule that is gone, or
// that now sets another, is a route Companion keeps taking. Through the real engine.
describe("a signal no rule sets any more", () => {
  const ruleSetting = (signal: string, name = `sets ${signal}`) => ({
    name,
    enabled: false,
    trigger: { id: "pco.service-started", params: {} },
    conditions: [],
    action: { id: "companion.signal-from-roster", params: params({ signal }) },
    cooldownSec: 0,
    oncePerService: false,
  });

  before(async () => {
    await automationEngine.init();
  });
  beforeEach(async () => {
    for (const r of automationEngine.listRules()) await automationEngine.removeRule(r.id);
  });

  it("is removed with the rule that set it", async () => {
    const rule = await automationEngine.addRule(ruleSetting("gone-tb") as never);
    await signalStore.set("gone-tb", "Vox 1");
    await automationEngine.removeRule(rule.id);
    assert.ok(!("gone-tb" in signalStore.all()));
  });

  it("is kept while another rule still sets it", async () => {
    const one = await automationEngine.addRule(ruleSetting("shared-tb", "one") as never);
    await automationEngine.addRule(ruleSetting("shared-tb", "two") as never);
    await signalStore.set("shared-tb", "Vox 2");
    await automationEngine.removeRule(one.id);
    assert.equal(signalStore.all()["shared-tb"]?.value, "Vox 2");
  });

  it("is removed when its rule is saved setting another signal, and kept on any other edit", async () => {
    const rule = await automationEngine.addRule(ruleSetting("old-tb") as never);
    await signalStore.set("old-tb", "Vox 4");
    await automationEngine.updateRule(rule.id, { name: "renamed" });
    assert.equal(signalStore.all()["old-tb"]?.value, "Vox 4");
    await automationEngine.updateRule(rule.id, { action: { id: "companion.signal-from-roster", params: params({ signal: "new-tb" }) } as never });
    assert.ok(!("old-tb" in signalStore.all()));
  });

  it("is untouched by a rule that sets none", async () => {
    await signalStore.set("other-tb", "Vox 1");
    const rule = await automationEngine.addRule({ ...ruleSetting("x"), action: { id: "log.message", params: { message: "hi" } } } as never);
    await automationEngine.removeRule(rule.id);
    assert.equal(signalStore.all()["other-tb"]?.value, "Vox 1");
  });
});
