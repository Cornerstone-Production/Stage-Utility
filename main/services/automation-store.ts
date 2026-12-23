// Persisted rules + the two global flags.
//
// simulate defaults TRUE and disarmed defaults FALSE: a fresh install evaluates
// rules and logs what they would do, but cannot command anything.

import { MAX_RULE_NAME, ruleNameProblem, type AutomationSettings, type Rule } from "../types/automation.js";
import { DataStore, keepUnreadableEntries } from "./data-store.js";
import { isSafeKey } from "./safe-key.js";
import { CALL_TRIGGER_ID } from "./cue-aliases.js";
import { asArray, asObject, checked, optional, refuse, required, restoreKept, restoredAround, uniqueIds } from "./restore-check.js";
import { fitOneLine, isRecord } from "../types/is-record.js";
import { isCooldown } from "./rule-steps.js";

/**
 * A restored rules file: each rule shaped the way POST /api/automation/rules
 * requires (a name, a trigger and an action), and every called cue passing the
 * same name checks addRule and updateRule apply — run against the restored set,
 * not the rules in memory it replaces. Param issues are NOT a refusal: a rule
 * with them lands as it was saved and shows Needs setup, which is what
 * automation-restore-keeps-issues.test.ts pins.
 *
 * A step's params, when present, must be an object. A called cue must have
 * them: without a name a save refuses it anyway, and the cue checks read every
 * rule's params, so one missing failed inside ANOTHER rule's check with a
 * TypeError naming neither. Other steps may omit them, as a save allows.
 *
 * One of three places a rule's shape is checked: normalizeSteps in
 * routes/automation-routes.ts is another, for a request body, and withSteps in
 * rule-steps.ts the third, for whatever the file holds at boot. Change one,
 * change all three.
 */
const FILE = "automation-rules.json";

/** Why an entry of the rules file is not a rule, or null: one with no text id is
 *  not a rule anything can find, run or edit, so its store keeps it aside. */
function ruleProblem(r: unknown): string | null {
  return !isRecord(r) ? "not an object" : typeof r.id !== "string" ? "no id" : null;
}

const rulesRestoreCheck = checked(async (raw, leaveOut) => {
  const list = asArray(raw, "the rules");
  // An entry the store keeps aside (ruleProblem) is restored as it is; see restoreKept.
  const all = restoreKept(list, FILE, "automation", ruleProblem, leaveOut, (entry, i) => {
    const what = `rule ${i + 1}`;
    const rule = asObject(entry, what);
    required(rule.id, "string", `${what}'s id`);
    if (!isSafeKey(rule.id as string)) refuse(`${what}'s id is not allowed`);
    required(rule.name, "string", `${what}'s name`);
    const label = typeof rule.name === "string" && rule.name ? `rule "${rule.name}"` : what;
    // A name past what a save takes is read as one line, never a reason to refuse the file.
    const nameFits = ruleNameProblem(rule.name) === null || (rule.name as string).trim() === "";
    const fitted = nameFits ? rule : { ...rule, name: fitOneLine(rule.name as string, MAX_RULE_NAME) || (rule.id as string) };
    if (!nameFits) restoredAround("automation", `${what}'s name`, rule.name, `not one line of at most ${MAX_RULE_NAME} characters; kept as "${String(fitted.name)}"`);
    for (const step of ["trigger", "action"] as const) {
      const s = asObject(rule[step], `${what}'s ${step}`);
      required(s.id, "string", `${what}'s ${step} id`);
      if (s.params !== undefined) asObject(s.params, `${label}'s ${step} params`);
      else if (step === "trigger" && s.id === CALL_TRIGGER_ID) refuse(`${label} is a called command with no trigger params`);
    }
    optional(rule.enabled, "boolean", `${what}'s enabled`);
    optional(rule.oncePerService, "boolean", `${what}'s oncePerService`);
    optional(rule.confirmRequired, "boolean", `${what}'s confirmRequired`);
    if (rule.cooldownSec !== undefined && !isCooldown(rule.cooldownSec)) refuse(`${what}'s cooldownSec must be a number of seconds, 0 or more`);
    if (rule.conditions !== undefined) {
      asArray(rule.conditions, `${what}'s conditions`).forEach((entry, j) => {
        const c = asObject(entry, `${label}'s condition ${j + 1}`);
        required(c.id, "string", `${label}'s condition ${j + 1} id`);
        if (c.params !== undefined) asObject(c.params, `${label}'s condition ${j + 1} params`);
      });
    }
    return fitted;
  });
  const rules = all.filter((r) => ruleProblem(r) === null) as Record<string, unknown>[];
  // addRule mints a fresh id, so two rules never share one; a cue's buttons and
  // the Activity log find a rule by it.
  uniqueIds(rules, "the rules");
  // Lazily: the engine imports this store.
  const { automationEngine } = await import("./automation-engine.js");
  const [first] = automationEngine.cueProblemsIn(rules as unknown as Rule[]);
  if (first) refuse(`rule "${first.rule}": ${first.problem}`);
  return all;
});

/** POST /api/automation/settings takes the two flags as booleans and nothing else. */
const settingsRestoreCheck = checked((raw) => {
  const s = asObject(raw, "the automation settings");
  optional(s.simulate, "boolean", "simulate");
  optional(s.disarmed, "boolean", "disarmed");
  return s;
});

const rules = new DataStore<Rule[]>(FILE, [], "config", {
  restoreCheck: rulesRestoreCheck,
  keep: keepUnreadableEntries(FILE, "automation", ruleProblem),
});
const settings = new DataStore<AutomationSettings>(
  "automation-settings.json",
  {
    simulate: true,
    disarmed: false,
  },
  "config",
  { restoreCheck: settingsRestoreCheck },
);

export const automationStore = {
  /** Why automation-rules.json could not be read, while it cannot: see DataStore.unreadable(). */
  rulesUnreadable() {
    return rules.unreadable();
  },
  /** Why saves to the rules are refused, or null: see DataStore.refusingSaves(). */
  refusingSaves() {
    return rules.refusingSaves();
  },
  /**
   * A rule with no `conditions` reads as having none. The restore check above and
   * docs/automation.md both let a rule omit them, and every reader (ruleIssues,
   * the engine's condition checks) assumes an array, so the gap is closed here,
   * where each of those gets its rules. An entry that is not a rule at all (a
   * hand edit: `null`, a number) the store keeps aside: reading `conditions` off
   * one made every boot exit.
   */
  async loadRules(): Promise<Rule[]> {
    return (await rules.load()).map((r) => (Array.isArray(r.conditions) ? r : { ...r, conditions: [] }));
  },
  async saveRules(next: Rule[]): Promise<void> {
    return rules.save(next);
  },
  async loadSettings(): Promise<AutomationSettings> {
    const s = await settings.load();
    return { simulate: s.simulate !== false, disarmed: s.disarmed === true };
  },
  async saveSettings(patch: Partial<AutomationSettings>): Promise<AutomationSettings> {
    return settings.update((c) => ({ ...c, ...patch }));
  },
};
