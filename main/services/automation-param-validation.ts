// automation-param-validation.ts — is a trigger/condition/action's stored params
// good enough to run?
//
// PURE, and shared: the renderer imports this the same way it imports
// automation-triggers.ts's types, so the rule editor's live inline errors, the
// layout editor's inspector, and the server's save-time gate all read the exact
// same rule rather than three hand-copies drifting apart. See docs/automation.md.
//
// A number field is NEVER "missing" here: NumberInput cannot display a blank box,
// so an absent value reads as `numberParamDefault(spec)` — 0, pulled into the
// spec's own [min, max] — the same default ParamField, the RossTalk button
// inspector and every provider's own read already agree on. NOT `spec.min ?? 0`:
// for a param with a negative floor (only `offsetMinutes` today, min -720) that
// fallback landed on the floor itself, storing a fresh pick 12 hours from where
// the operator meant it and displaying that same wrong floor for a legacy value
// that was never set. That is also why the "seed number defaults on pick" fix
// matters: before it, a freshly chosen step's number params were genuinely
// `undefined` in storage while the field displayed a default, so a required
// threshold could be saved unset and never fire.
//
// A multi-enum follows `optional` like every other field: required unless it says
// otherwise. The two that treat a blank selection as "matches everything"
// (`time.day-of-week`'s `days`, `pco.before-plan-time`'s `timeTypes` — see the
// "Unconfigured means both" comment on the latter) are declared `optional`, so a
// rule using that intended default is not marked as needing setup. A multi-enum
// that must name something (a stage message's groups) leaves it off. A POPULATED
// value is checked against a static option list, and against `exclusiveChoice`.

import type { ParamDef } from "../types/automation.js";
import { plural } from "./plural.js";
import { isOneLine, isRecord } from "../types/is-record.js";

/** The longest a text param may be. Every one is typed into a one-line box: a
 *  value past this, or with a line break in it, came from a hand-built request. */
export const MAX_PARAM_TEXT = 500;

export interface ParamIssue {
  key: string;
  message: string;
}

/** One field that needs setup, located within a rule. `index` is the condition's
 *  position in `rule.conditions`, present only when `step === "condition"` — a
 *  rule has exactly one trigger and one action, but any number of conditions. */
export interface RuleIssue extends ParamIssue {
  step: "trigger" | "condition" | "action";
  index?: number;
  /** The field's own label, prefixed with the condition's label when a rule has
   *  more than one condition — otherwise there is nothing to disambiguate. */
  label: string;
  /** The server refuses the whole write over this one rather than saving the
   *  rule turned off. Only `ruleIssues`' `conditionValues` option sets it. */
  refused?: true;
}

/** "1 field needs attention" / "4 fields need attention" — the rule editor's
 *  footer and the rules list's refusal toast share this exact wording. */
export function fieldsNeedAttention(n: number): string {
  return plural(n, "field needs attention", "fields need attention");
}

/** A number param's own default: 0, pulled into its declared [min, max] — never
 *  the bare floor, which is wrong for the one param with a negative min
 *  (`offsetMinutes`, -720: the floor is 12 hours before, 0 is "right now").
 *  Shared by the seed below, the rule editor's ParamField and the RossTalk
 *  button inspector — not typed against `ParamDef` so `main/types/rosstalk.ts`'s
 *  `RossTalkParam` (same `min`/`max`, a different `options` shape) can use it
 *  too. See the module doc. */
export function numberParamDefault(spec: { min?: number; max?: number }): number {
  let n = 0;
  if (spec.min !== undefined && n < spec.min) n = spec.min;
  if (spec.max !== undefined && n > spec.max) n = spec.max;
  return n;
}

/** Every number param's default — what a fresh pick of a trigger/condition/
 *  action must seed immediately, so the field never displays a value it has
 *  not actually stored. See the module doc. */
export function seedNumberDefaults(specs: ParamDef[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const spec of specs) {
    if (spec.type === "number") out[spec.key] = numberParamDefault(spec);
  }
  return out;
}

/** A multi-enum param's stored value as a list: the comma-separated string every
 *  multi-enum is kept as, trimmed, blanks dropped. One reader for the rule editor,
 *  the validator and the actions that take a list. */
export function choiceList(value: unknown): string[] {
  return String(value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
}

/** Strict 24-hour clock text, in minutes since midnight. */
export function clockMinutes(value: unknown): number | null {
  if (typeof value !== "string" || value.length !== 5) return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** The editor's comma-separated day indices. No selection means every day. */
export function weekdayList(value: unknown): number[] | null {
  if (value === undefined || value === "") return [];
  if (typeof value !== "string") return null;
  const days = value.split(",").map((day) => day.trim());
  if (days.some((day) => !/^[0-6]$/.test(day)) || new Set(days).size !== days.length) return null;
  return days.map(Number);
}

/** Each malformed value of one condition, by the field it is in. */
function conditionValueIssues(id: string, params: Record<string, unknown>): ParamIssue[] {
  const issues: ParamIssue[] = [];
  if (id === "time.between") {
    if (clockMinutes(params.from) === null) issues.push({ key: "from", message: "From must be a 24-hour time in HH:MM format (00:00–23:59)." });
    if (clockMinutes(params.to) === null) issues.push({ key: "to", message: "To must be a 24-hour time in HH:MM format (00:00–23:59)." });
  }
  if (id === "time.day-of-week" && weekdayList(params.days) === null) {
    issues.push({ key: "days", message: "Days must be comma-separated integers from 0 to 6 with no blanks or duplicates." });
  }
  return issues;
}

/** A malformed condition value is refused when submitted, even on a disabled rule. */
export function conditionValueProblem(id: string, params: Record<string, unknown>): string | null {
  return conditionValueIssues(id, params)[0]?.message ?? null;
}

/** A "key-value" param's stored JSON, as key/value pairs — [] for blank, null for
 *  text that is not a JSON object at all. A row with a blank key can never reach
 *  here: KeyValueField filters one out before it ever calls onChange, so "every
 *  row has a key" is enforced live, in KeyValueField itself, against rows nothing
 *  has committed yet — not against what this function is handed. */
function parseKeyValueRows(value: unknown): [string, string][] | null {
  const raw = String(value ?? "").trim();
  if (raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    return Object.entries(parsed).map(([k, v]) => [k, String(v ?? "")]);
  } catch {
    return null;
  }
}

/** The range a number must fall in, worded for an error message. */
function rangeSentence(min: number | undefined, max: number | undefined): string {
  if (min !== undefined && max !== undefined) return `Must be between ${min} and ${max}`;
  if (min !== undefined) return `Must be at least ${min}`;
  if (max !== undefined) return `Must be at most ${max}`;
  return "Must be a number";
}

/** "Required", or "Required — <help>" when the spec has one — every required
 *  string and missing required number share this wording. */
function requiredMessage(spec: ParamDef): string {
  return spec.help ? `Required — ${spec.help}` : "Required";
}

/**
 * PURE. One step's params against its own registry spec — a trigger's, a
 * condition's or an action's `params`, whichever the caller is validating.
 *
 * Returns one issue per bad field, in spec order. An optional field is never an
 * issue when it is empty; a field the spec does not list at all is never
 * inspected — an id this registry no longer has (a retired trigger, an action
 * renamed) is the caller's problem, not this function's, and it declines rather
 * than manufacturing issues against params it cannot interpret.
 */
export function validateParams(specs: ParamDef[], params: Record<string, unknown>): ParamIssue[] {
  const issues: ParamIssue[] = [];
  for (const spec of specs) {
    const value = params[spec.key];
    switch (spec.type) {
      case "string": {
        const text = String(value ?? "");
        if (text !== "" && !isOneLine(text, MAX_PARAM_TEXT)) {
          issues.push({ key: spec.key, message: `Must be one line of at most ${MAX_PARAM_TEXT} characters` });
        } else if (!spec.optional && text.trim() === "") {
          issues.push({ key: spec.key, message: requiredMessage(spec) });
        }
        break;
      }

      case "number": {
        const present = value !== undefined && value !== null && !(typeof value === "string" && value.trim() === "");
        if (!present) {
          if (spec.optional) break; // resolves to numberParamDefault(spec), always in range
          issues.push({ key: spec.key, message: requiredMessage(spec) });
          break;
        }
        // Number(true) is 1 and Number([]) is 0: only a number or its text is one.
        const n = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
        if (!Number.isFinite(n)) {
          issues.push({ key: spec.key, message: "Must be a number" });
          break;
        }
        if (spec.integer && !Number.isInteger(n)) {
          issues.push({ key: spec.key, message: "Must be a whole number" });
          break;
        }
        if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) {
          issues.push({ key: spec.key, message: rangeSentence(spec.min, spec.max) });
        }
        break;
      }

      case "enum": {
        const current = String(value ?? "").trim();
        if (!current) {
          // A default stands for a blank, so a blank is not unset.
          if (!spec.optional && !spec.default) issues.push({ key: spec.key, message: `Pick a ${spec.label.toLowerCase()}` });
          break;
        }
        // A RUNTIME list (optionsFrom) answering without the stored value is
        // never an issue — the value may simply be off right now (ProPresenter
        // unreachable, a target deleted since the rule was written). ParamField
        // shows the amber "no longer offered" note instead; see ParamField.
        if (spec.optionsFrom) break;
        if (spec.options && spec.options.length > 0 && !spec.options.some((o) => o.value === current)) {
          issues.push({ key: spec.key, message: `Pick a ${spec.label.toLowerCase()}` });
        }
        break;
      }

      case "multi-enum": {
        const picked = choiceList(value);
        if (picked.length === 0) {
          if (!spec.optional) issues.push({ key: spec.key, message: "Pick at least one" });
          break;
        }
        // One choice that stands for everything, and so cannot be ticked beside
        // the others ("Everyone" next to a group).
        if (spec.exclusiveChoice && picked.length > 1 && picked.includes(spec.exclusiveChoice.value)) {
          issues.push({ key: spec.key, message: spec.exclusiveChoice.message });
          break;
        }
        if (spec.optionsFrom) break;
        if (spec.options && spec.options.length > 0) {
          const bad = picked.some((v) => !spec.options!.some((o) => o.value === v));
          if (bad) issues.push({ key: spec.key, message: `Pick a ${spec.label.toLowerCase()}` });
        }
        break;
      }

      case "key-value": {
        const rows = parseKeyValueRows(value);
        if (rows === null) {
          issues.push({ key: spec.key, message: "This isn't a valid list" });
          break;
        }
        if (!spec.optional && rows.length === 0) {
          issues.push({ key: spec.key, message: `Add at least one ${(spec.keyLabel ?? "row").toLowerCase()}` });
        }
        break;
      }
    }
  }
  return issues;
}

/** One step's own label and params, as looked up from whichever registry shape
 *  the caller holds — the server's `Record<string, {label,params}>`, or the
 *  renderer's `Spec[]` arrays off `GET /api/automation/registry`. Returning null
 *  for an id the registry does not have is what lets `ruleIssues` skip a step an
 *  older release saved that this version no longer lists, exactly as the rule
 *  editor's own Selects already do. */
export type StepSpecLookup = (
  kind: "trigger" | "condition" | "action",
  id: string,
) => { label: string; params: ParamDef[] } | null;

/** The shape of one rule `ruleIssues` needs — just enough to walk its three
 *  kinds of step, so a caller can pass a full `Rule`, a `Partial<Rule>` merged
 *  onto an existing one, or a POST body being validated before it has an id. */
export interface RuleStepsLike {
  trigger: { id: string; params: Record<string, unknown> };
  conditions: { id: string; params: Record<string, unknown> }[];
  action: { id: string; params: Record<string, unknown> };
}

/** One trigger or action step's issues — the shape those two share, and the
 *  reason they never need a label prefix: a rule has exactly one of each, so
 *  there is nothing to disambiguate (unlike conditions, see ruleIssues). */
function simpleStepIssues(
  step: "trigger" | "action",
  lookup: StepSpecLookup,
  id: string,
  params: Record<string, unknown>,
  unknownSteps: boolean,
): RuleIssue[] {
  const spec = lookup(step, id);
  if (!spec) return unknownSteps ? [unknownStep(step, id)] : [];
  return validateParams(spec.params, params).map((issue) => ({
    ...issue,
    step,
    label: fieldLabel(spec.params, issue.key),
  }));
}

/**
 * PURE. Every field across a rule's trigger, conditions and action that needs
 * setup before the rule should run.
 *
 * Condition labels are prefixed with the condition's own label only when the
 * rule carries more than one — with zero or one there is nothing to
 * disambiguate, and a rule's trigger and action fields never need a prefix at
 * all: a rule has exactly one of each.
 */
export function ruleIssues(
  rule: RuleStepsLike,
  lookup: StepSpecLookup,
  opts: {
    /** Flag a step whose id is empty or not in the registry. The server judges a
     *  STORED rule this way, since such a rule can never run (a hand-edited file,
     *  an id a later release removed); a draft in the browser is still choosing. */
    unknownSteps?: boolean;
    /** Mark each condition value the server refuses outright (conditionValueProblem)
     *  `refused`, adding an issue where the field has no other. The editor asks, so the
     *  field says so before Save; the server's own judgement does not include them,
     *  since it answers them with a 400 before it judges anything. */
    conditionValues?: boolean;
  } = {},
): RuleIssue[] {
  const out: RuleIssue[] = [];
  const unknownSteps = opts.unknownSteps === true;

  out.push(...simpleStepIssues("trigger", lookup, rule.trigger.id, rule.trigger.params, unknownSteps));

  const multipleConditions = rule.conditions.length > 1;
  rule.conditions.forEach((c, index) => {
    const condition = lookup("condition", c.id);
    if (!condition) {
      if (unknownSteps) out.push({ ...unknownStep("condition", c.id), index });
      return;
    }
    // A field the server refuses keeps one message (its own, when it has one: a
    // blank From stays "Required") and is marked refused either way.
    const own: (ParamIssue & { refused?: true })[] = validateParams(condition.params, c.params);
    for (const r of opts.conditionValues ? conditionValueIssues(c.id, c.params) : []) {
      const i = own.findIndex((o) => o.key === r.key);
      if (i === -1) own.push({ ...r, refused: true });
      else own[i] = { ...own[i], refused: true };
    }
    for (const issue of own) {
      const field = fieldLabel(condition.params, issue.key);
      out.push({
        ...issue,
        step: "condition",
        index,
        label: multipleConditions ? `${condition.label} · ${field}` : field,
      });
    }
  });

  out.push(...simpleStepIssues("action", lookup, rule.action.id, rule.action.params, unknownSteps));

  return out;
}

/** One sentence for every bad field of one step ("Row: Must be a whole number;
 *  ..."), or null when it is good: what a caller that refuses outright, rather
 *  than saving a rule turned off, tells its caller. */
export function paramProblem(specs: ParamDef[], params: Record<string, unknown>): string | null {
  const issues = validateParams(specs, params);
  if (issues.length === 0) return null;
  return issues.map((i) => `${fieldLabel(specs, i.key)}: ${i.message}`).join("; ");
}

/** A step no registry entry answers for: never chosen, or one this version does not have. */
function unknownStep(step: RuleIssue["step"], id: string): RuleIssue {
  const label = step === "trigger" ? "Trigger" : step === "action" ? "Action" : "Condition";
  return {
    key: "id",
    step,
    label,
    message: id === "" ? `Choose ${step === "action" ? "an" : "a"} ${step}` : `"${id}" is not a ${step} this version has`,
  };
}

/** A field's own label, off its spec — falls back to the key when a spec is
 *  somehow missing it, which never happens for a real ParamDef but keeps this
 *  total rather than partial. */
function fieldLabel(specs: ParamDef[], key: string): string {
  return specs.find((s) => s.key === key)?.label ?? key;
}
