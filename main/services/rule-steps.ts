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
// params gets empty ones. A switch, cooldown or once-per-service of the wrong
// type (`enabled: "false"` is truthy, so it ran) is named the same way and the
// rule is turned off, with a cooldown of 0, once-per-service false and, for a
// confirm-before-running that cannot be read, the confirm asked for, until it
// is saved again. The rule is never dropped.

import type { Rule } from "../types/automation.js";
import { isRecord } from "../types/is-record.js";

type Step = Rule["trigger"];

const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";

/** A rule's cooldown as a save and a restore accept it: a number of seconds, 0 or more. */
export function isCooldown(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** The rule with every step and flag readable, and the ones that could not be read. */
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
  const stepsMalformed = malformed.length;
  const flag = <T>(name: string, v: unknown, ok: (v: unknown) => v is T, fallback: T): T => {
    if (v === undefined) return fallback;
    if (ok(v)) return v;
    malformed.push(name);
    return fallback;
  };
  const enabled = flag("switch", raw.enabled, isBoolean, false);
  const cooldownSec = flag("cooldown", raw.cooldownSec, isCooldown, 0);
  const oncePerService = flag("once per service", raw.oncePerService, isBoolean, false);
  // Absent stays absent (no confirm step); one that cannot be read asks for the confirm.
  const confirm = raw.confirmRequired === undefined ? {} : { confirmRequired: flag("confirm before running", raw.confirmRequired, isBoolean, true) };
  // A flag that could not be read turns the rule off: what it was meant to do is unknown.
  const flagsRead = malformed.length === stepsMalformed;
  return { rule: { ...rule, trigger, action, conditions, enabled: enabled && flagsRead, cooldownSec, oncePerService, ...confirm }, malformed };
}
