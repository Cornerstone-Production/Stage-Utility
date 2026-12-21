// rule-registry-issues.ts — a rule judged against THIS build's step registries.
//
// ONE copy, for the rules routes (a save, the rules list) and the Companion cue
// import: an imported cue is held to exactly what the rule editor's save holds a
// rule to, because it is the same call.

import { AUTOMATION_ACTIONS } from "./automation-actions.js";
import { AUTOMATION_CONDITIONS } from "./automation-conditions.js";
import { AUTOMATION_TRIGGERS } from "./automation-triggers.js";
import {
  ruleIssues,
  type RuleIssue,
  type RuleStepsLike,
  type StepSpecLookup,
} from "./automation-param-validation.js";

/** Use the engine registries so new provider params are validated immediately. */
const specLookup: StepSpecLookup = (kind, id) => {
  const def =
    kind === "trigger" ? AUTOMATION_TRIGGERS[id] : kind === "condition" ? AUTOMATION_CONDITIONS[id] : AUTOMATION_ACTIONS[id];
  return def ? { label: def.label, params: def.params } : null;
};

/** Check against the current registry without mutating the rule, even when the editor is stale. */
export function issuesFor(rule: RuleStepsLike): RuleIssue[] {
  return ruleIssues(rule, specLookup);
}

/**
 * What the rules list marks a STORED rule as needing: issuesFor, plus a step
 * this build has no entry for (a hand-edited file, a removed integration),
 * since such a rule can never run. Not on a save, where the editor judges a
 * draft without it and would be left with a rule turned off and no field marked.
 */
export function listedIssues(rule: RuleStepsLike): RuleIssue[] {
  return ruleIssues(rule, specLookup, { unknownSteps: true });
}
