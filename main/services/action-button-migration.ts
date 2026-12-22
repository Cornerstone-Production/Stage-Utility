// action-button-migration.ts — every Run an action Button becomes a cue Button.
//
// A Button set to Run an action (`action-button`) called `invokeAction` directly and
// so ignored Simulate, Disarm, the cooldown and the service guard, while a Button
// set to Fire a cue obeyed all of them. Every press is a cue now. This is the pass
// that turns the old Buttons into the new ones, once, at start-up.
//
// Each `action-button`, in every view (Home and the console views included, nested
// objects included), becomes a `cue-button` with the same label, position, look and
// style, bound to a NEW rule that belongs to it (`ownedBy`) and carries the stored
// action id and params. An action id the registry no longer has still migrates: the
// rule editor shows an unknown action rather than dropping it, and dropping it here
// would lose what the operator had.
//
// The migration changes behaviour on purpose: those Buttons now obey Simulate and
// Disarm.
//
// A view that arrives later (an import) is converted the same way, by the same
// function, so no Button ever keeps ignoring Simulate and Disarm.
//
// `planActionButtonMigration` is PURE: it plans. `runActionButtonMigration` writes
// the rules and hands the views back for the caller to save (stage-controller.ts,
// in the pass that already owns the views file). A pass that died between its two
// writes is safe to run again: a Button whose rule is already there (same
// `ownedBy`) is bound to that rule rather than given a second.

import { randomUUID } from "node:crypto";

import type { Rule } from "../types/automation.js";
import type { View } from "../types/stage.js";
import type { LayoutObject } from "../types/views.js";
import { calledCueName } from "./cue-aliases.js";
import { withSteps } from "./rule-steps.js";
import { deriveCueName } from "./cue-name.js";
import { BUTTON_CUE, buttonCueRule, chosenLabel, namesTakenForNewCue, ruleParams } from "./cue-naming.js";
import { slugForNewCue } from "./cue-slug.js";
import { migrateViews } from "./never-chosen-defaults.js";
import { automationStore } from "./automation-store.js";
import { errorMessage } from "./errors.js";
import { plural } from "./plural.js";
import { scrub } from "./scrub.js";
import { viewsStore } from "./views-store.js";

/**
 * What a Run an action Button was stored as. The type is gone from the config union
 * (nothing makes one any more), but a layout saved before it went, or an import of
 * one, still holds them, and this pass is what turns each into a Button of the one
 * kind. Read from stored JSON, so every field is checked as it is used.
 */
interface StoredActionButton {
  type: "action-button";
  actionId?: unknown;
  params?: Record<string, unknown>;
  label?: string;
}

const isStoredActionButton = (cfg: unknown): cfg is StoredActionButton =>
  (cfg as { type?: unknown } | null | undefined)?.type === "action-button";

/** What the pass would do. */
export interface ActionButtonMigration {
  /** The views after the pass; the SAME array when nothing changed. */
  views: View[];
  /** The rules to add, each belonging to one Button. Empty when every Button already has its rule. */
  rules: Rule[];
  /** How many Buttons were converted, rules already there included. */
  count: number;
  /** Buttons with no action chosen: left unconverted, since there is nothing for a command to run. */
  unconfigured: number;
  /** How many of those per view name, in the order the views appear. */
  perView: { viewName: string; count: number }[];
}

/**
 * Plan the migration of every Run an action Button in `views`.
 *
 * `actionLabel` is the registry's name for an action id, which names the rule of a
 * Button with no label of its own; undefined for an id the registry does not have.
 */
export function planActionButtonMigration(
  views: readonly View[],
  existingRules: readonly Rule[],
  actionLabel: (actionId: string) => string | undefined,
): ActionButtonMigration {
  const taken = namesTakenForNewCue(existingRules);
  // The same Button, found again by a pass that died before it finished.
  const ownedAlready = new Map<string, string>();
  for (const r of existingRules) {
    // A hand-edited owned rule with no cue name binds nothing: it is not "already there".
    const name = r.ownedBy ? calledCueName(r.trigger) : "";
    if (r.ownedBy && name) ownedAlready.set(`${r.ownedBy.viewId}\n${r.ownedBy.objectId}`, name);
  }

  const rules: Rule[] = [];
  // By view id: names are not unique, and two views called "Console" are two entries.
  const perView = new Map<string, { viewName: string; count: number }>();
  let count = 0;
  let unconfigured = 0;

  // Returns `o` itself when it is not converted, which is what migrateViews reads
  // as "this view is untouched". Embedded views are separate entries in the store,
  // reached by its loop over views; objects nested in a container by its walk.
  const convert = (o: LayoutObject, view: View): LayoutObject => {
    let next = o;
    const cfg: unknown = o.config;
    if (isStoredActionButton(cfg)) {
      // A hand-edited layout may hold no action id, or a non-string one. Nothing to press:
      // left as it is, drawing Needs converting, and counted so the run can say so.
      const actionId = typeof cfg.actionId === "string" ? cfg.actionId : "";
      if (!actionId.trim()) {
        unconfigured++;
        return o;
      }
      const known = ownedAlready.get(`${view.id}\n${o.id}`);
      const label = chosenLabel(cfg.label);
      const registryName = actionLabel(actionId)?.trim() || actionId;
      // The rule is read by an operator in a list: the label the Button wears, or
      // the action's own name. The cue is named from the same, unless the label
      // has no letters in it.
      const ruleName = label ?? registryName;
      let cueName = known;
      if (cueName === undefined) {
        cueName = deriveCueName(slugForNewCue(ruleName) ? ruleName : registryName, taken, BUTTON_CUE);
        taken.add(cueName);
        rules.push({
          ...buttonCueRule({
            name: ruleName,
            cueName,
            action: { id: actionId, params: ruleParams(cfg.params) },
            ownedBy: { viewId: view.id, objectId: o.id },
          }),
          id: randomUUID(),
        });
      }
      next = {
        ...o,
        config: { type: "cue-button", cue: cueName, ...(typeof cfg.label === "string" ? { label: cfg.label } : {}) },
      };
      count++;
      const entry = perView.get(view.id);
      if (entry) entry.count++;
      else perView.set(view.id, { viewName: view.name, count: 1 });
    }
    return next;
  };

  const out = migrateViews(views, convert);
  return { views: out, rules, count, unconfigured, perView: [...perView.values()] };
}

/** The one line a run logs, or null when there was nothing to migrate. */
export function migrationLine(m: Pick<ActionButtonMigration, "count" | "perView">, via: boolean | "save" = false): string | null {
  if (m.count === 0) return null;
  const where = m.perView.map((p) => `${scrub(p.viewName)} ${p.count}`).join(", ");
  const what = m.count === 1 ? "1 Run an action button to its own command" : `${m.count} Run an action buttons to their own commands`;
  const arrived = via === "save" ? " on save" : via ? " on import" : "";
  return `[automation] ${via ? "converted" : "migrated"} ${what}${arrived} (${where})`;
}

/** What the pass reads and writes, so a test can swap any of it. */
export interface ActionButtonMigrationDeps {
  loadRules(): Promise<Rule[]>;
  /**
   * Append `rules` to the ones already there. Never throws for a write that landed in part: it
   * returns the rules that did land and the failure that stopped the rest (null when all landed).
   */
  addRules(rules: Rule[]): Promise<AddRulesResult>;
  /** Why the rules or the views would refuse a save, or null. */
  refusal(): Error | null;
  /** The registry's name for an action id. */
  actionLabel(actionId: string): string | undefined;
}

/** What an `addRules` write achieved. */
export interface AddRulesResult {
  /** The rules that are now stored, in order. */
  written: Rule[];
  /** Why the rest were not, or null. */
  failure: unknown;
}

/** What one run did. */
export interface ActionButtonMigrationRun {
  /** The views to save: the SAME array when nothing changed. */
  views: View[];
  /** How many new rules this run wrote. The caller says so when saving the views then fails. */
  rulesWritten: number;
  /** The cue names of those rules, for a caller that has to say which were kept. */
  cuesWritten: string[];
  /** What to log on success, or null. */
  line: string | null;
  /** What to log as an error, or null: why the Buttons were left alone. */
  failure: string | null;
}

async function storeDeps(): Promise<ActionButtonMigrationDeps> {
  // Lazily: the action registry reaches back into the stage controller, which calls this.
  const { AUTOMATION_ACTIONS } = await import("./automation-actions.js");
  return {
    // Steps made readable as the engine makes them (rule-steps.ts): this pass runs at boot,
    // before the engine, and one rule with no trigger stopped the server starting here.
    loadRules: async () => (await automationStore.loadRules()).map((r) => withSteps(r).rule),
    // One atomic write: all of them landed or none did.
    addRules: async (rules) => {
      try {
        await automationStore.saveRules([...(await automationStore.loadRules()), ...rules]);
        return { written: rules, failure: null };
      } catch (failure) {
        return { written: [], failure };
      }
    },
    refusal: () => automationStore.refusingSaves() ?? viewsStore.refusingSaves(),
    actionLabel: (id) => AUTOMATION_ACTIONS[id]?.label,
  };
}

/**
 * The same deps over the RUNNING engine, for a pass made while the server is up. Rules written
 * straight to the store would not be in the engine until the next start, and a Button bound to
 * a cue the engine does not know refuses every press (and the engine's next save would rewrite
 * the store without them). New rules go through `addRule`, which gives each its id; the cue
 * names the Buttons keep are the plan's own.
 */
export async function liveRulesDeps(): Promise<ActionButtonMigrationDeps> {
  const { automationEngine } = await import("./automation-engine.js");
  return {
    ...(await storeDeps()),
    loadRules: async () => automationEngine.listRules(),
    // One rule at a time through the engine, so a failure part-way leaves the earlier ones stored.
    addRules: async (rules) => {
      const written: Rule[] = [];
      for (const { id: _id, ...rule } of rules) {
        try {
          written.push(await automationEngine.addRule(rule));
        } catch (failure) {
          return { written, failure };
        }
      }
      return { written, failure: null };
    },
  };
}

/**
 * The store before the engine has read the rules (the start-up pass runs ahead of
 * `automationEngine.init()`, which then loads what this wrote); the running engine after.
 */
async function defaultDeps(): Promise<ActionButtonMigrationDeps> {
  const { automationEngine } = await import("./automation-engine.js");
  return automationEngine.hasLoadedRules() ? liveRulesDeps() : storeDeps();
}

/**
 * The whole pass over the views the controller holds: plan, write the new rules,
 * return the views. Writes the RULES and not the views, so the two writes are told
 * apart.
 *
 * Runs at every start, on import and on a layout save; with nothing to convert it writes and says
 * nothing. A failure is returned as `failure`, never swallowed into "done": the
 * next start tries again over the same Buttons, which until then draw "Needs
 * converting" and do nothing (the app has no renderer that presses one).
 */
export function runActionButtonMigration(
  views: View[],
  opts: ActionButtonMigrationOpts = {},
): Promise<ActionButtonMigrationRun> {
  // One pass at a time. A pass plans from the rules it read and writes after awaits; a second
  // pass (an import during a layout save) planning from the same snapshot would give one Button
  // two rules, or fail on the first one's cue name.
  const run = passes.then(() => migrateOnce(views, opts));
  passes = run.then(() => undefined, () => undefined);
  return run;
}

let passes: Promise<void> = Promise.resolve();

interface ActionButtonMigrationOpts {
  /** Views arriving through an import rather than the start-up pass: worded as such on the log. */
  onImport?: boolean;
  /** A layout saved by the editor (an older tab can send the type back): worded as such. */
  onSave?: boolean;
  deps?: ActionButtonMigrationDeps;
}

async function migrateOnce(
  views: View[],
  opts: ActionButtonMigrationOpts,
): Promise<ActionButtonMigrationRun> {
  const left = (failure: string | null): ActionButtonMigrationRun => ({ views, rulesWritten: 0, cuesWritten: [], line: null, failure });
  const d = opts.deps ?? (await defaultDeps());
  let existing: Rule[];
  try {
    existing = await d.loadRules();
  } catch (err) {
    return left(refusedSentence(err));
  }
  // After the load, not before: a store that has not been read yet cannot say it
  // is unreadable, and an unreadable rules file reads as no rules at all. Writing
  // over that is how an operator's cues are lost, so nothing is changed until a
  // start reads it.
  const refusal = d.refusal();
  if (refusal) return left(refusedSentence(refusal));
  const plan = planActionButtonMigration(views, existing, d.actionLabel);
  if (plan.unconfigured > 0) {
    console.warn(
      `[automation] ${scrub(plural(plan.unconfigured, "Run an action button"))} with no action chosen ${scrub(plan.unconfigured === 1 ? "was" : "were")} left unconverted: ` +
        "they show Needs converting and do nothing. Choose an action for each in the layout editor, or delete it.",
    );
  }
  if (plan.count === 0) return left(null);
  if (plan.rules.length > 0) {
    const { written, failure } = await d.addRules(plan.rules);
    if (failure !== null) {
      // The rules that landed stay: a retry binds each Button to the rule that carries its
      // `ownedBy`, so nothing is written twice. Said, so the operator can see what is kept.
      const kept = written.map((r) => String(r.trigger.params.name));
      return {
        views,
        rulesWritten: written.length,
        cuesWritten: kept,
        line: null,
        failure:
          `[automation] ${plural(plan.count, "Run an action button")} were not converted: only ${written.length} of ${plan.rules.length} cues could be saved (${errorMessage(failure)})` +
          (kept.length > 0 ? `; kept ${kept.join(", ")}, which the next start reuses` : "") +
          ". They show Needs converting and do nothing until the next start converts them.",
      };
    }
  }
  return { views: plan.views, rulesWritten: plan.rules.length, cuesWritten: plan.rules.map((r) => String(r.trigger.params.name)), line: migrationLine(plan, opts.onSave ? "save" : opts.onImport), failure: null };
}

function refusedSentence(why: unknown): string {
  return `[automation] Run an action buttons were not converted: ${errorMessage(why)}. They show Needs converting and do nothing until the next start that reads it converts them.`;
}
