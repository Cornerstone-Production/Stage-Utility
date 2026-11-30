// owned-press.ts — the command that belongs to one Button.
//
// A Button stores one thing, a command's name. Choosing a Companion button or an
// app action on it makes a command that exists for that Button alone (a Called by
// name rule carrying `ownedBy`), so every guard a command has applies to the press:
// Simulate, Disarm, the service guard and the activity log. This file is the pure
// half (finding the Button's own rule, what kind of press it is) and the two writes.
//
// The rule is written when the pick is made, not when the layout is saved, and the
// same request points the Button in its saved layout at it, so a pick sent as the page
// closes still binds. Picking again on the same Button rewrites that rule in place,
// found by `ownedBy`, so the command's name does not change when the label or the
// pick does.
//
// A failure is RETURNED, never thrown and never logged away: the caller leaves the
// Button as it was and tells the operator what the server said. The server logs
// the rule it adds or rewrites on a tagged `[automation]` line, owner included.

import { calledCueName, cueKey } from "@main/services/cue-aliases";
import { errorMessage } from "@main/services/errors";
import { ownedRuleFor, type DraftButton, type PressTarget } from "@main/services/owned-press-plan";
import type { OwnedBy, Rule } from "@main/types/automation";
import type { LayoutObject } from "@main/types/views";

import { invoke } from "../lib/api";

export { ownedRuleFor, type PressTarget };

/** What a Button presses: a Companion button, an app action, or an existing command. */
export type PressKind = "companion" | "action" | "command";

/** The Button a rule belongs to: the view it is on, `"home"` for Home, and its object id. */
export type PressOwner = OwnedBy;

/** The action id that presses one Companion button. */
export const COMPANION_PRESS = "companion.press";

/**
 * Which choice the Presses control shows for a Button: its own rule's action
 * decides Companion or App action, a cue naming anything else is A command, and a
 * Button with no cue yet has made no choice (null).
 */
export function pressKindOf(rules: readonly Rule[], owner: PressOwner, cue: string): PressKind | null {
  const own = ownedRuleFor(rules, owner, cue);
  const bound = cueKey(cue);
  // A Button re-pointed at another command leaves its old rule behind, owned and
  // unused: that Button is on A command, not on the rule it no longer presses.
  if (own && bound !== "" && calledCueName(own.trigger) === bound) {
    return own.action.id === COMPANION_PRESS ? "companion" : "action";
  }
  return bound === "" ? null : "command";
}

/** `warning`: written, but a follow-up step failed and the operator should be told. */
/** `layoutRev`: the layout's revision after the server bound the stored Button, when it did. */
type Wrote = { ok: true; cue: string; rule: Rule; warning?: string; layoutRev?: number } | { ok: false; error: string };

/**
 * Every Button in a layout's objects, nested ones included, that names a command, with the
 * command it names: what an editor holds as the draft, which `/api/cues/usage` (the SAVED
 * views) does not know yet. The server picks the ones that name the command it is rewriting.
 */
export function draftButtons(objects: readonly LayoutObject[], viewId: string): DraftButton[] {
  const out: DraftButton[] = [];
  const visit = (list: readonly LayoutObject[]) => {
    for (const o of list) {
      const c = o.config as { type?: string; cue?: unknown };
      if (c.type === "cue-button" && typeof c.cue === "string" && cueKey(c.cue) !== "") {
        out.push({ viewId, objectId: o.id, cue: c.cue });
      }
      if (o.children?.length) visit(o.children);
    }
  };
  visit(objects);
  return out;
}

/**
 * Make, or rewrite, the command that belongs to this Button.
 *
 * ONE request (POST /api/automation/owned-press): the server reads the rules, where the
 * command is used and the names the manifest lists fresh, decides what to write, and writes
 * it (see main/services/owned-press-plan.ts for the decision, copy on write included). It
 * was a read-rules, read-usage, read-manifest, write sequence from here, which a page that
 * is closing could only begin: only the first request of a sequence leaves before the page.
 * The caller tells it what only it knows, the Buttons of the unsaved layout that name the
 * command.
 */
export async function writeOwnedRule(opts: {
  owner: PressOwner;
  /** The command the Button is bound to now ("" for none), to pick between rules when several name it. */
  cue: string;
  /** The Button's own label; blank, or the old default, falls back to the pick's name. */
  label: string | undefined;
  target: PressTarget;
  /** The Buttons in the draft layout (a copy not saved yet is only here). */
  draftButtons?: readonly DraftButton[];
}): Promise<Wrote> {
  try {
    const made = await invoke<{ cue: string; rule: Rule; warning?: string; layoutRev?: number }>("automation:writeOwnedPress", {
      owner: opts.owner,
      cue: opts.cue,
      label: opts.label,
      target: opts.target,
      draftButtons: opts.draftButtons ?? [],
    });
    return { ok: true, ...made };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

/**
 * List the Button's own command with the other commands: it stops belonging to its
 * Button. Nothing else changes, and the Button keeps pressing it. The rule is looked
 * up now, not taken from what the panel last drew, so a write that has just landed is
 * the one released.
 */
export async function listWithCommands(owner: PressOwner, cue: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { rules } = await invoke<{ rules: Rule[] }>("automation:rules");
    const own = ownedRuleFor(rules, owner, cue);
    if (!own) return { ok: false, error: "This Button has no command of its own to list." };
    await invoke("automation:updateRule", { id: own.id, patch: { ownedBy: null } });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}
