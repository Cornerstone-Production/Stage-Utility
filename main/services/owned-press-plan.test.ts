// Pins planOwnedPress: the decision an owned-press write makes from the server's facts.
// Update when the Button owns a rule nobody else shares; add when it has none; add with
// a hand-over when another Button also presses the rule (copy on write).
// Every name below is invented.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buttonCueRule } from "./cue-naming.js";
import { cueKey } from "./cue-aliases.js";
import { planOwnedPress, type OwnedPressFacts, type OwnedPressRequest } from "./owned-press-plan.js";
import type { Rule } from "../types/automation.js";
import type { CueButtonUse } from "./button-ownership.js";

const ME = { viewId: "v1", objectId: "o1" };
const OTHER = { viewId: "v2", objectId: "o2" };
const ACTION = { id: "companion.press", params: { page: 1 } };

function ownedRule(cueName: string, owner = ME): Rule {
  return { id: "r1", ...buttonCueRule({ name: "Old name", cueName, action: { id: "old", params: {} }, ownedBy: owner, says: "Old says" }) };
}

function use(owner: { viewId: string; objectId: string }): CueButtonUse {
  return { ...owner, viewName: "View", label: "", home: false };
}

function request(over: Partial<OwnedPressRequest> = {}): OwnedPressRequest {
  return { owner: ME, cue: "btn_old", target: { action: ACTION, name: "  Picked  " }, draftButtons: [], ...over };
}

function facts(rules: Rule[], usage: [string, CueButtonUse[]][] = []): OwnedPressFacts {
  return { rules, usage: new Map(usage), manifest: () => ({ cues: [], actions: [] }) as never };
}

describe("planOwnedPress", () => {
  it("rewrites the rule the Button owns, keeping its command name and following the pick", async () => {
    const plan = await planOwnedPress(request({ label: "My label" }), facts([ownedRule("Btn_Old")]));
    assert.equal(plan.kind, "update");
    if (plan.kind !== "update") return;
    assert.equal(plan.id, "r1");
    assert.equal(plan.cue, "btn_old");
    assert.equal(plan.patch.name, "My label");
    assert.deepEqual(plan.patch.action, ACTION);
    assert.equal(plan.patch.enabled, true);
    assert.equal(plan.patch.trigger.params.says, "Picked");
    assert.equal(plan.patch.trigger.params.name, "Btn_Old", "the command's own name never changes");
  });

  it("uses the pick's name as the rule name when the label is blank", async () => {
    const plan = await planOwnedPress(request({ label: "  " }), facts([ownedRule("btn_old")]));
    assert.equal(plan.kind === "update" && plan.patch.name, "Picked");
  });

  it("adds a new command when the Button owns none, with no hand-over", async () => {
    const plan = await planOwnedPress(request({ label: "Fresh" }), facts([]));
    assert.equal(plan.kind, "add");
    if (plan.kind !== "add") return;
    assert.equal(plan.handOver, null);
    assert.equal(plan.rule.name, "Fresh");
    assert.deepEqual(plan.rule.ownedBy, ME);
    assert.equal(plan.rule.trigger.params.name, plan.cue);
    assert.equal(plan.rule.trigger.params.says, "Picked");
    assert.match(plan.cue, /^btn_/);
  });

  it("leaves a shared rule alone, hands it to the first other user, and adds a new one", async () => {
    const rule = ownedRule("btn_old");
    const plan = await planOwnedPress(request(), facts([rule], [["btn_old", [use(ME), use(OTHER), use(OTHER)]]]));
    assert.equal(plan.kind, "add");
    if (plan.kind !== "add") return;
    assert.deepEqual(plan.handOver, { id: "r1", to: OTHER });
    assert.deepEqual(plan.rule.ownedBy, ME);
    assert.notEqual(cueKey(plan.cue), "btn_old", "the new command must not reuse the shared name");
  });

  it("counts a draft Button that names the command as a sharer", async () => {
    const plan = await planOwnedPress(
      request({ draftButtons: [{ ...OTHER, cue: " BTN_OLD " }, { ...ME, cue: "btn_old" }] }),
      facts([ownedRule("btn_old")]),
    );
    assert.equal(plan.kind === "add" && plan.handOver?.to.objectId, "o2");
  });

  it("treats a rule the Button owns under another command name as its own, and hands it over when shared", async () => {
    const plan = await planOwnedPress(request({ cue: "btn_zzz" }), facts([ownedRule("btn_a")], [["btn_a", [OTHER].map(use)]]));
    assert.equal(plan.kind, "add");
    if (plan.kind !== "add") return;
    assert.deepEqual(plan.handOver, { id: "r1", to: OTHER });
  });

  it("does not ask for the manifest on an update", async () => {
    const f = facts([ownedRule("btn_old")]);
    f.manifest = () => {
      throw new Error("manifest read on an update");
    };
    assert.equal((await planOwnedPress(request(), f)).kind, "update");
  });

  it("names the rule for the action's id when the pick has no name", async () => {
    const plan = await planOwnedPress(request({ target: { action: ACTION, name: "  " } }), facts([ownedRule("btn_old")]));
    assert.equal(plan.kind === "update" && plan.patch.name, "companion.press");
    assert.equal(plan.kind === "update" && plan.patch.trigger.params.says, "companion.press");
  });
});
