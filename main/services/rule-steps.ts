// rule-steps.ts — a stored rule with every step an object, whatever the file held.
//
// automation-rules.json can arrive by a copied data dir or a hand edit (a
// restore refuses a broken rule), and every reader (the cue names, the pairs,
// the manifest, the engine) reads `rule.trigger.id` and `rule.action.params`
// without asking. One rule with no `trigger` stopped the server booting. A step
// that is not an object with a non-empty string id becomes `{ id: "", params: {} }`,
// which no trigger, condition or action has, so the rule never fires. Engine init
// names it on /log at every boot (an empty id counts, since the repaired rule is
// saved that way), and the rules page lists it under Needs setup. A step with no
// params gets empty ones. The rule is never dropped.

import type { Rule } from "../types/automation.js";
import { isRecord } from "../types/is-record.js";

type Step = Rule["trigger"];

/** The rule with every step readable, and the steps that were not a step at all. */
export function withSteps(rule: Rule): { rule: Rule; malformed: string[] } {
  const raw = rule as unknown as Record<string, unknown>;
  const malformed: string[] = [];
  const step = (name: string, s: unknown): Step => {
    if (!isRecord(s) || typeof s.id !== "string" || s.id === "") {
      malformed.push(name);
      return { id: "", params: {} };
    }
    return isRecord(s.params) ? (s as Step) : { ...(s as Step), params: {} };
  };
  const trigger = step("trigger", raw.trigger);
  const action = step("action", raw.action);
  const conditions = Array.isArray(raw.conditions) ? raw.conditions.map((c, i) => step(`condition ${i + 1}`, c)) : [];
  return { rule: { ...rule, trigger, action, conditions }, malformed };
}
