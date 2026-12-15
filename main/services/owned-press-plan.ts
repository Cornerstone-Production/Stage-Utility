// owned-press-plan.ts — what writing a Button's own command does, decided in one place.
//
// A Button stores one thing, a command's name. Choosing a Companion button or an app
// action on it makes a command that exists for that Button alone (a Called by name rule
// carrying `ownedBy`). The write is decided here, from three facts about the SERVER that
// must be read fresh (the rules, where each command is used, the names the manifest
// lists), and carried out by POST /api/automation/owned-press in one request, so a
// closing page cannot half-apply it.
//
// PURE: no store, no engine. The route reads the facts and runs the plan; the fixture the
// renderer's tests answer through runs the same plan against an in-memory rule list. The
// manifest is asked for only when a new command is named: building it can ask Companion.
//
// COPY ON WRITE: when another Button also presses the Button's rule (a duplicate made
// before this pick), rewriting it would change what the copy does under its feet. The rule
// is left as it is, handed to the first of those Buttons as its own, and this Button gets
// a new command.

import { deriveCueName } from "./cue-name.js";
import { calledCueName, cueKey } from "./cue-aliases.js";
import { BUTTON_CUE, buttonCueRule, chosenLabel, namesTakenForNewCue } from "./cue-naming.js";
import { slugForNewCue } from "./cue-slug.js";
import type { CueButtonUse } from "./button-ownership.js";
import type { OwnedBy, Rule } from "../types/automation.js";

/** What a pick presses, and what it is called. */
export interface PressTarget {
  action: Rule["action"];
  /** The picked button's or action's own name: the rule's name when the Button has no label. */
  name: string;
}

/** What the caller asks for. */
export interface OwnedPressRequest {
  owner: OwnedBy;
  /** The command the Button is bound to now ("" for none), to pick between rules when several name it. */
  cue: string;
  /** The Button's own label; blank, or the old default, falls back to the pick's name. */
  label?: string;
  target: PressTarget;
  /** The Buttons of the editor's unsaved layout and the command each names: a copy not saved yet is only here. */
  draftButtons: readonly DraftButton[];
}

/** One Button of an unsaved layout, with the command it names. */
export interface DraftButton extends OwnedBy {
  cue: string;
}

/** The facts about the server the plan is made from. */
export interface OwnedPressFacts {
  rules: readonly Rule[];
  /** Where each command is used, keyed by cueKey (button-ownership's cueUsage, as a Map). */
  usage: ReadonlyMap<string, readonly CueButtonUse[]>;
  /** The names the manifest lists, read only when a new command is named: a rewrite keeps its name. */
  manifest: () => Parameters<typeof namesTakenForNewCue>[1] | Promise<Parameters<typeof namesTakenForNewCue>[1]>;
}

export type OwnedPressPlan =
  | {
      kind: "update";
      id: string;
      cue: string;
      patch: Pick<Rule, "name" | "action"> & { enabled: true };
      /** What a Button with no label of its own draws, so it follows the pick. Set on the trigger as it is when the save's
       *  turn comes, so a rename or a learned state written meanwhile is kept; the command's own name never changes. */
      says: string;
    }
  | {
      kind: "add";
      cue: string;
      rule: Omit<Rule, "id">;
      /** Another Button's rule, given to that Button once this one has its own. */
      handOver: { id: string; to: OwnedBy } | null;
    };

const sameOwner = (a: OwnedBy | undefined, b: OwnedBy) => !!a && a.viewId === b.viewId && a.objectId === b.objectId;

/**
 * The rule that belongs to this Button, or null. When more than one names it (a
 * hand-edited file), the one the Button is bound to wins, so the editor reads the
 * rule the Button actually presses.
 */
export function ownedRuleFor(rules: readonly Rule[], owner: OwnedBy, cue: string): Rule | null {
  const mine = rules.filter((r) => sameOwner(r.ownedBy, owner));
  const bound = cueKey(cue);
  return mine.find((r) => bound !== "" && calledCueName(r.trigger) === bound) ?? mine[0] ?? null;
}

/** Every Button other than `owner` that names `cue`: the saved views' and the draft's, each once. */
function otherUsers(facts: OwnedPressFacts, cue: string, req: OwnedPressRequest): OwnedBy[] {
  const seen = new Set<string>();
  return [...(facts.usage.get(cueKey(cue)) ?? []), ...req.draftButtons.filter((b) => cueKey(b.cue) === cueKey(cue))].filter((u) => {
    const id = `${u.viewId}\n${u.objectId}`;
    if (sameOwner(u, req.owner) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** An update plan's patch against `rule` as it is now: `says` set on its current trigger, nothing else of it touched. */
export function rewriteOf(plan: Extract<OwnedPressPlan, { kind: "update" }>, rule: Rule): Pick<Rule, "name" | "action" | "trigger"> & { enabled: true } {
  return { ...plan.patch, trigger: { ...rule.trigger, params: { ...rule.trigger.params, says: plan.says } } };
}

export async function planOwnedPress(req: OwnedPressRequest, facts: OwnedPressFacts): Promise<OwnedPressPlan> {
  const pickName = req.target.name.trim() || req.target.action.id;
  // The rule's name, in the Automation list, is the label first. What the Button DRAWS when
  // its label is blank is `says`, and that is the pick's name only: a label typed at pick
  // time and cleared later would otherwise leave the Button drawing the old label.
  const ruleName = chosenLabel(req.label) ?? pickName;
  const owned = ownedRuleFor(facts.rules, req.owner, req.cue);
  let handOver: { id: string; to: OwnedBy } | null = null;
  if (owned) {
    const cue = calledCueName(owned.trigger);
    const sharer = otherUsers(facts, cue, req)[0];
    if (!sharer) {
      return { kind: "update", id: owned.id, cue, patch: { name: ruleName, action: req.target.action, enabled: true }, says: pickName };
    }
    handOver = { id: owned.id, to: { viewId: sharer.viewId, objectId: sharer.objectId } };
  }
  const taken = namesTakenForNewCue(facts.rules, await facts.manifest());
  // The label first, the pick's name when the label has no letters in it.
  const newCue = deriveCueName(slugForNewCue(ruleName) ? ruleName : req.target.name, taken, BUTTON_CUE);
  // `says` because a Button with no label draws the command's spoken name, and without it the
  // manifest falls back to the rule's name, and the Button's pick can have been renamed since.
  return {
    kind: "add",
    cue: newCue,
    rule: buttonCueRule({ name: ruleName, cueName: newCue, action: req.target.action, ownedBy: req.owner, says: pickName }),
    handOver,
  };
}
