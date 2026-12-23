// cue-pairs.ts — which cues are two halves of one thing, and what reads its state.
//
// PURE: no I/O, no engine. The settings page imports it — `cuePairs` for the
// rows that may carry a state binding, `stateBindingParams` for what the editor
// writes — so nothing here may reach for a file or a socket.
//
// An ON/OFF pair is the object a voice assistant is asked to turn on and off:
// `<base>_on` and `<base>_off`, which is exactly what the Companion import
// writes. Everything that has to know what a pair IS asks here — the generated
// Home Assistant config, the states route, the rule editor — because the answer
// used to live only inside home-assistant-yaml.ts and a second copy of it is how
// the switch and the sensor would come to disagree about what a pair is.
//
// FORMER NAMES COUNT. A Companion button relabelled on one side of a pair
// renames its cue and keeps the old name as an alias (see cue-aliases.ts), which
// leaves `screens_on` beside `projectors_off` — two halves of one projector that
// pair up under no current name at all. Matching former names as well keeps the
// pair together, and keeps it under the base an already-pasted Home Assistant
// config was written with.
//
// THE STATE BINDING lives on the `_on` half. Companion answers a press the
// moment it hands it to a control and never says what the projector did, so a
// generated switch can only report what it asked for — unless somebody tells
// this app where the answer is. That is a Companion CUSTOM VARIABLE the
// operator's own buttons set: `projectors_state` = `on` / `off`. Stage Utility
// only ever reads it.
//
// A cue that does NOT press a Companion button has no such variable to read, and
// does not need one — this app is already talking to the device. Those bindings
// are `app:<source>` (see app-state-sources.ts), and a pair whose ON half
// starts an output this app can watch — `reaper.transport` RECORD, `obs.record`
// START, `obs.stream` START, `obs.virtual-cam` START — is bound to that
// output's source IMPLICITLY: it is the only answer there is, and a Record/Stop
// pair reporting nothing until somebody found a select would be optimistic for
// no reason. An explicit
// `stateVariable` on either half always wins over the implicit one, so a pair
// can still be pointed somewhere else, or left unbound, by hand.
//
// HIDDEN FROM HOME is the other per-cue setting stored the same way: a cue the
// operator wants over voice but not as an entity in the house. See
// isHiddenFromHome — absent means shown, so nothing an upgrade finds changes.

import {
  APP_STATE_FAMILIES,
  APP_STATE_SOURCES,
  appStateFamilyRef,
  appStateProblem,
  appStateRef,
  isAppStateRef,
  type AppStateFamilyId,
  type AppStateSourceId,
} from "./app-state-sources.js";
import { isCompanionVariableRef } from "./companion-export.js";
import { STATE_ANY_OTHER } from "./companion-state-source.js";
// From cue-aliases, NOT from the trigger registry: the registry reaches
// node:url, and this module is imported by the settings page.
import { CALL_TRIGGER_ID, calledCueName, cueKey, parseAliases } from "./cue-aliases.js";
import type { Rule } from "../types/automation.js";

/** The values a bound pair's variable is expected to hold, absent anything else. */
export const STATE_ON_DEFAULT = "on";
export const STATE_OFF_DEFAULT = "off";

/**
 * The off value meaning "anything else" — any value that is not the on value.
 *
 * Exact matching is right for a variable an operator's own buttons set to `on`
 * and `off`, and wrong for a STATUS variable with more than two answers. A
 * HyperDeck's `status` is `Record` while it records and `Stopped`, `Preview`,
 * `Play`, `Forward`, `Rewind`, `Jog` or `Shuttle` when it does not — seven off
 * values, and a pair bound to one of them reads unknown in the other six.
 *
 * With `*` as the off value, only the ON value is spelled out: the read is on
 * when it matches and off otherwise, INCLUDING an empty string, which is what a
 * module writes for a device it has not heard from yet. `unknown` then means
 * only what it says — no variable by that name, or no Companion to ask.
 *
 * Off ONLY. `*` as the on value would make a pair read on whatever the device
 * is doing, which is the silent failure this whole binding exists to remove, so
 * stateBindingProblem refuses it.
 *
 * DEFINED in companion-state-source.ts, whose inference table writes it on
 * every status row, and re-exported here beside the other two values a binding
 * can hold. It cannot be declared here: this module imports companion-export,
 * which imports that one.
 */
export { STATE_ANY_OTHER };

/** Where a pair's real state is read from, and what the two answers look like. */
export interface StateBinding {
  /**
   * What to read: a custom variable (`projectors_state`, or `custom:` prefixed)
   * or a module one (`Booth-Overhead-Light:power_state`). See parseVariableRef.
   */
  variable: string;
  /** The value that means on. Compared trimmed, case-sensitively. */
  onValue: string;
  /** The value that means off, or `*` for anything that is not the on value. */
  offValue: string;
}

/**
 * The binding in a cue's trigger params, or null when it has none.
 *
 * Stored as three plain params, because `Rule.trigger.params` is
 * `Record<string, string | number>` — the same reason `aliases` is stored
 * comma-joined rather than the type being widened for one field. This module is
 * the only place that knows the keys.
 *
 * A blank `stateVariable` is NO binding, not a binding to "": clearing the
 * select in the editor writes the key with an empty value rather than deleting
 * it, and reading that as a binding would make every such pair permanently
 * unknown.
 */
export function stateBindingOf(params: Record<string, string | number>): StateBinding | null {
  const variable = String(params.stateVariable ?? "").trim();
  if (!variable) return null;
  return {
    variable,
    onValue: String(params.stateOnValue ?? "").trim() || STATE_ON_DEFAULT,
    offValue: String(params.stateOffValue ?? "").trim() || STATE_OFF_DEFAULT,
  };
}

/** The stored form. Every key is written, blank for none, so clearing one saves. */
export function stateBindingParams(binding: Partial<StateBinding> | null): Record<string, string> {
  return {
    stateVariable: binding?.variable?.trim() ?? "",
    stateOnValue: binding?.onValue?.trim() ?? "",
    stateOffValue: binding?.offValue?.trim() ?? "",
  };
}

/** The stored value of `homeAssistant` that means "keep this cue out of Home". */
export const HOME_HIDDEN = "hidden";

/**
 * Is this cue deliberately kept out of Home Assistant?
 *
 * ABSENT MEANS SHOWN, and so does any other value: the flag was added to cues
 * that already existed, and a rules file written before it must not lose every
 * entity in the house on upgrade. Only the exact string `hidden` hides.
 *
 * Voice is unaffected either way — `POST /api/cues/<name>` fires a hidden cue
 * exactly as it fires a shown one. Hidden is about which entities Home
 * Assistant is told to create, and nothing else.
 */
export function isHiddenFromHome(params: Record<string, string | number>): boolean {
  return String(params.homeAssistant ?? "").trim().toLowerCase() === HOME_HIDDEN;
}

/** The stored form. Written blank for shown, so clearing the switch saves. */
export function homeVisibilityParams(hidden: boolean): Record<string, string> {
  return { homeAssistant: hidden ? HOME_HIDDEN : "" };
}

/**
 * Why this binding cannot be saved, or null when it can.
 *
 * Refused rather than corrected: a variable name Companion could not have is a
 * cue whose state reads 404 forever, and a pair whose on and off values are the
 * same is a switch that says "on" whatever the projector is doing. Both are
 * silent from the operator's side, so both are a 400 at the moment they are
 * typed.
 */
export function stateBindingProblem(params: Record<string, string | number>): string | null {
  const binding = stateBindingOf(params);
  if (!binding) return null;
  if (isAppStateRef(binding.variable)) {
    // An app source is refused for the SAME reason a malformed Companion ref is:
    // a name nothing answers to is a switch that reads unknown forever, and the
    // refusal names the sources that do exist.
    const problem = appStateProblem(binding.variable);
    if (problem) return problem;
  } else if (!isCompanionVariableRef(binding.variable)) {
    return (
      `"${binding.variable}" is not a Companion variable — a custom variable ` +
      `(letters, digits, _, - and . only) or <connection label>:<variable name>`
    );
  }
  // Checked BEFORE the equal-values case, which `*`/`*` would otherwise be
  // reported as: the answer an operator needs is that `*` belongs on the off
  // field, not that the two fields match.
  if (binding.onValue === STATE_ANY_OTHER) {
    return `"${STATE_ANY_OTHER}" means "anything else" and can only be the off value`;
  }
  if (binding.onValue === binding.offValue) {
    return `the on and off values are both "${binding.onValue}", so the state could never be read`;
  }
  return null;
}

/**
 * Does this cue name look like half of an ON/OFF pair?
 *
 * An ORPHAN — `projectors_on` with its `_off` half deleted — is not a lone cue
 * and must never be published as one. Home Assistant would get a
 * `script.projectors_on`, pressable from the house, that turns the projectors
 * on with no way to turn them off. It happened for the moment between two
 * deletes, and Home Assistant created and removed an entity for it; pasting a
 * freshly downloaded YAML makes it permanent.
 *
 * NAME-SHAPED, not pair-derived, on purpose: the question is asked about a cue
 * that is NOT in any pair, so there is no pair to ask. `<base>_on`/`<base>_off`
 * is exactly what the Companion import writes and what cuePairs matches on.
 *
 * Here so the manifest and the generated YAML cannot disagree. They did: the
 * manifest filtered orphans and the YAML did not, so the fragment an operator
 * pastes carried an entity the integration's own list said did not exist.
 */
export function isPairHalfName(cue: string): boolean {
  return /_(on|off)$/.test(cueKey(cue));
}

/**
 * What this value means for this binding: on, off, or neither.
 *
 * ONE predicate, because the question is asked in two places that must agree —
 * the read that answers `GET /api/cues/states`, and the settle re-read that
 * decides whether a press has landed. They disagreed: the settle path compared
 * `value === wantValue` literally, and `wantValue` for an OFF press is fed
 * straight from `binding.offValue`, which is `*` on six of the twelve rows in
 * companion-state-source.ts. `"Stopped" === "*"` is false forever, so a pair
 * bound on `Recording` / off `*` never early-exited its window: eight re-reads
 * a second apart against the Companion running the service, and then
 * `[cues] state of … did not settle within 8 s` on EVERY successful stop. The
 * switch stayed correct; only the log lied, in the exact place an operator
 * looks first when a pair really does stick.
 *
 * `*` is "anything that is not the on value" — see STATE_ANY_OTHER — so the on
 * value is checked FIRST and a value matching it is never off, whatever the
 * off value says. A value matching neither is `null`: the caller says why.
 *
 * Here rather than in cue-states.ts because this is the module that owns what a
 * binding IS, and because a second copy of the `*` rule is what this replaces.
 */
export function stateFor(binding: StateBinding, value: string): "on" | "off" | null {
  if (value === binding.onValue) return "on";
  if (binding.offValue === STATE_ANY_OTHER || value === binding.offValue) return "off";
  return null;
}

/** One ON/OFF pair among a set of rules. */
export interface CuePair {
  /**
   * The shared base of the two names — `projectors` for `projectors_on` and
   * `projectors_off`. This is the Home Assistant switch's id and the key in
   * `GET /api/cues/states`, so it is the base that MATCHED, which for a
   * half-renamed pair is the former one the pasted config already uses.
   */
  base: string;
  /** The `_on` half's current cue name. */
  onName: string;
  /** The `_off` half's current cue name. */
  offName: string;
  on: Rule;
  off: Rule;
  /** The pair was only found through a former name — one half was renamed. */
  viaFormerName: boolean;
  /** Where this pair's real state is read from, or null for an optimistic pair. */
  binding: StateBinding | null;
  /**
   * The pair is kept out of Home Assistant — one switch the operator turned
   * off, not a cue that failed. The ON half owns the flag; see cuePairs.
   */
  hiddenFromHome: boolean;
}

/** One cue rule, with everything it answers to, current name first. */
interface Keyed {
  rule: Rule;
  name: string;
  keys: string[];
}

/**
 * The ON/OFF pairs among a set of rules, sorted by base.
 *
 * Greedy and deterministic: the cues are walked in rule order and each is tried
 * under its current name before any former one, so a pair that matches by name
 * always wins over one that only matches through an alias, and no cue is ever
 * used by two pairs. Order matters only in configurations the engine already
 * refuses to save (one rule's name being another's former name), and the
 * alternative — a cue in two pairs — is two Home Assistant switches sharing a
 * turn_off.
 *
 * A rule whose cue name is already taken by an earlier rule is skipped, matching
 * the generated config: the engine refuses duplicates, and a hand-built list is
 * read first-wins rather than last.
 */
export function cuePairs(rules: readonly Rule[]): CuePair[] {
  const cues: Keyed[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (rule.trigger.id !== CALL_TRIGGER_ID) continue;
    const name = calledCueName(rule.trigger);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    cues.push({ rule, name, keys: [name, ...parseAliases(rule.trigger.params)] });
  }

  // One index of everything every cue answers to. The NAMES are written after
  // the aliases so a current name wins the lookup — the engine refuses a rule
  // whose name is another's former name, and if one ever got in, the live name
  // is the honest answer.
  const index = new Map<string, Keyed>();
  for (const cue of cues) {
    for (const alias of cue.keys.slice(1)) if (!index.has(alias)) index.set(alias, cue);
  }
  for (const cue of cues) index.set(cue.name, cue);

  const claimed = new Set<Keyed>();
  const out: CuePair[] = [];
  for (const cue of cues) {
    for (const key of cue.keys) {
      if (claimed.has(cue)) break;
      if (!key.endsWith("_on")) continue;
      const base = key.slice(0, -"_on".length);
      if (!base) continue;
      const on = index.get(`${base}_on`);
      const off = index.get(`${base}_off`);
      // `on !== cue` is the case where another cue's current name is this one's
      // former name: that cue owns the base, and this one must not claim it.
      if (!on || !off || on !== cue || off === cue || claimed.has(off)) continue;
      claimed.add(cue);
      claimed.add(off);
      out.push({
        base,
        onName: cue.name,
        offName: off.name,
        on: cue.rule,
        off: off.rule,
        viaFormerName: key !== cue.name || `${base}_off` !== off.name,
        // The `_off` half INHERITS the binding, so the operator sets it once.
        // Read from the off half as a fallback rather than ignored, because a
        // hand-edited rules file with it on the other half is otherwise a
        // setting that is saved and does nothing.
        // An EXPLICIT binding on either half first, then the one this pair's own
        // ON action implies. See implicitStateBinding.
        binding:
          stateBindingOf(cue.rule.trigger.params) ??
          stateBindingOf(off.rule.trigger.params) ??
          implicitStateBinding(cue.rule.action),
        // Same rule as the binding: the ON half is where a pair's settings
        // live, with the OFF half as a fallback, so a hand-edited rules file
        // carrying it on the other side is not a setting that saves and does
        // nothing. There is no third answer for the ON half to give — shown is
        // stored blank, which is exactly what absent looks like — so either
        // half saying `hidden` hides the pair. The editor only ever writes the
        // ON half, so the two disagree only by hand.
        hiddenFromHome:
          isHiddenFromHome(cue.rule.trigger.params) || isHiddenFromHome(off.rule.trigger.params),
      });
    }
  }

  return out.sort((a, b) => a.base.localeCompare(b.base));
}

/**
 * An ON action that starts something this app can watch, and the source that
 * watches it.
 *
 * A table rather than four `if`s: each entry is an action id, the one command
 * value that means "start", and the `app:` source reporting whether it is
 * running. Stage Utility is already talking to both devices, so the state
 * costs nothing — and the alternative, an optimistic pair, reports "recording"
 * after a Record the recorder never carried out.
 */
const IMPLIED_SOURCES: { actionId: string; command: string; source: AppStateSourceId }[] = [
  { actionId: "reaper.transport", command: "record", source: "reaper.recording" },
  { actionId: "obs.record", command: "start", source: "obs.recording" },
  { actionId: "obs.stream", command: "start", source: "obs.streaming" },
  { actionId: "obs.virtual-cam", command: "start", source: "obs.virtualCam" },
];

/**
 * The PARAMETERISED implications: an ON action whose own `layer` param names
 * what the source reads.
 *
 * Separate from the table above because the two ask different questions. Those
 * four are one action id carrying one command value out of several; these are a
 * whole action id ("hide a layer" is not a command on a "layer" action), and the
 * source they imply is not fixed — it is the layer the rule names.
 *
 * ONLY the switch-on direction, exactly as above. `pvp.unhide-layer` as an ON
 * half is a cue whose "on" means the layer is SHOWN, so binding it to
 * `layer-hidden` would report the switch backwards; it is left unbound and the
 * operator picks what they mean.
 */
const IMPLIED_FAMILIES: { actionId: string; family: AppStateFamilyId }[] = [
  { actionId: "pvp.hide-layer", family: "pvp.layer-hidden" },
  { actionId: "pvp.mute-layer", family: "pvp.layer-muted" },
];

/**
 * The binding this pair's own ON action implies, or null.
 *
 * Never overrides a stored `stateVariable`: cuePairs applies it last.
 *
 * Takes the ACTION rather than the rule, because the rule editor asks it about
 * a draft the operator is still typing, which is not a saved Rule.
 */
export function implicitStateBinding(onAction: Rule["action"]): StateBinding | null {
  const command = String(onAction.params.command ?? "").trim();
  const implied = IMPLIED_SOURCES.find((s) => s.actionId === onAction.id && s.command === command);
  if (implied) {
    const source = APP_STATE_SOURCES.get(implied.source)!;
    return {
      variable: appStateRef(implied.source),
      onValue: source.onValue,
      offValue: source.offValue,
    };
  }
  const family = IMPLIED_FAMILIES.find((f) => f.actionId === onAction.id);
  if (!family) return null;
  // The layer the rule NAMES. A draft with the field still blank implies
  // nothing: `app:pvp.layer-hidden:` is refused by the same parser that reads
  // it, so implying it would be a field showing a binding that cannot be saved.
  const layer = String(onAction.params.layer ?? "").trim();
  if (!layer) return null;
  const def = APP_STATE_FAMILIES.get(family.family)!;
  return {
    variable: appStateFamilyRef(family.family, layer),
    onValue: def.onValue,
    offValue: def.offValue,
  };
}

/**
 * Both halves press the SAME Companion button.
 *
 * A toggle button — one button, no OFF partner, "Booth Light ON" that is really
 * "Booth Light" — is imported as a pair whose two cues press it from both
 * directions, because a `script` in Home Assistant is a momentary switch that
 * snaps back and each tap toggles the light again. What tells the two
 * directions apart is the state variable, and nothing else: without one, Home
 * Assistant cannot know which way a press went. The generated config says so,
 * and so does the rule editor.
 *
 * Coordinates only — the fingerprint is not compared. Two halves that both
 * carry `p3 r1 c2` are one button whatever their stored labels or action ids
 * say, and a reconcile that has updated one half's fingerprint and not the
 * other's must not make a toggle pair look like an ordinary one.
 */
export function isTogglePair(pair: CuePair): boolean {
  const at = (rule: Rule): string | null => {
    if (rule.action.id !== "companion.press") return null;
    const p = rule.action.params;
    const parts = ["page", "row", "col"].map((k) => Number(p[k]));
    return parts.every((n) => Number.isFinite(n)) ? parts.join(":") : null;
  };
  const on = at(pair.on);
  return on !== null && on === at(pair.off);
}

/** The pairs that have somewhere to read their state from. */
export function boundCuePairs(rules: readonly Rule[]): CuePair[] {
  return cuePairs(rules).filter((p) => p.binding !== null);
}

/** "main_conf_tvs" -> "Main Conf Tvs". The cue name is all there is to go on. */
export function humaniseCueName(cue: string): string {
  return cue
    .split("_")
    .filter((w) => w !== "")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** Has the operator given this cue a spoken name of their own? */
export function hasSpokenName(params: Record<string, string | number>): boolean {
  return String(params.says ?? "").trim() !== "";
}

/**
 * What a person calls a cue: on a screen and in the manifest Home Assistant reads.
 * Not in the YAML pasted into Home Assistant, which keeps the naming it shipped
 * with (yamlNameOf in home-assistant-yaml.ts): its names are already entities in
 * somebody's Home Assistant, and regenerating it must not rename them.
 *
 * The operator's own `says` first, with a trailing "on" taken off: it is there so
 * the cue can be SAID and is not part of the thing's name. "Projectors on" is a
 * sentence; the switch is called Projectors. Falling back to the cue name
 * humanised, never to the rule's `name` field: a rule's name is a label in the
 * rules list that the operator may have worded for reading, not saying, and
 * GET /api/cues has always answered with the humanised cue name, which a Home
 * Assistant integration holds live. (Falling back to the rule's name instead is
 * the one-line alternative here.) A Button's own command is the exception: the manifest
 * reads its rule's name when `says` is blank (see cueManifest).
 *
 * Here rather than in cue-manifest.ts, which is where it was, because the rule
 * editor names the switch an operator is about to hide and cue-manifest reaches
 * stage-controller — a renderer importing it crashes the page at load.
 */
export function spokenCueName(params: Record<string, string | number>, fallback: string): string {
  const stripped = String(params.says ?? "").trim().replace(/\s+on$/i, "").trim();
  return stripped || humaniseCueName(fallback);
}

/** One cue that carries a name a person says: a switch or a script in the generated YAML, a switch or a button in the manifest. */
export interface SpokenCue {
  /** `switch:<base>` or `script:<cue name>`. Unique across the document. */
  key: string;
  /** `switch` or `script` — Home Assistant's own two domains. */
  kind: "switch" | "script" | "button";
  /** The id it gets in its domain: a pair's base, or a script's cue name. */
  id: string;
  /** The words, from `says` or the rule's name. */
  friendly: string;
}

/**
 * No two objects may share the name a person says — ACROSS THE KINDS, not
 * within each.
 *
 * A switch's `friendly_name` and a script's `alias` are the same thing to a
 * voice assistant: the words somebody says out loud. Two of them saying
 * "Projectors" is an assistant that picks one at random, and the operator finds
 * out which in the middle of a service. Disambiguating the switches on their own
 * — which is all this did — left two scripts whose cues have the same `says`
 * both called that, and a switch and a script colliding with each other
 * entirely unhandled.
 *
 * The Companion import already separates most of this on the way in: a name
 * found on two pages is spoken with its page name (see cueSlugs). A
 * hand-written cue has no page, and two operators typing the same `says` is
 * exactly what this catches.
 *
 * Three tiers, and every collision is resolved by the second or the third:
 *
 *  1. the words, when this is the only object saying them,
 *  2. else the id humanised — a pair's base, a script's cue name. Ids are
 *     unique WITHIN a kind, because a pair is keyed by a cue name the engine
 *     refuses to duplicate,
 *  3. else the id humanised with its domain, which separates the one case tier
 *     2 cannot: a pair based `projectors` and a one-shot cue called
 *     `projectors`, which are `switch.projectors` and `script.projectors` in
 *     Home Assistant and two different things.
 *
 * Returned as a map rather than a rewritten list so the switches and the scripts
 * can be emitted from their own loops while sharing one answer.
 */
export function distinctSpokenNames(items: readonly SpokenCue[]): Map<string, string> {
  const tally = (of: (item: SpokenCue) => string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const item of items) {
      const key = of(item).toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const said = tally((i) => i.friendly);
  const humanised = tally((i) => humaniseCueName(i.id));

  const out = new Map<string, string>();
  for (const item of items) {
    if ((said.get(item.friendly.toLowerCase()) ?? 0) < 2) {
      out.set(item.key, item.friendly);
      continue;
    }
    const fallback = humaniseCueName(item.id);
    out.set(
      item.key,
      (humanised.get(fallback.toLowerCase()) ?? 0) < 2 ? fallback : `${fallback} (${item.kind})`,
    );
  }
  return out;
}

/**
 * The custom variable an operator most likely means for a pair called `<slug>`,
 * or "" when nothing in Companion matches.
 *
 * `<slug>` and `<slug>_state` only, and case-insensitively. A looser match — a
 * variable whose name merely contains the slug — would bind `projectors` to
 * `projectors_last_error` and report the wrong thing with nobody having chosen
 * it.
 */
export function defaultStateVariable(slug: string, names: readonly string[]): string {
  const want = [slug, `${slug}_state`].map((s) => s.toLowerCase()).filter((s) => s !== "" && s !== "_state");
  for (const candidate of want) {
    const hit = names.find((n) => n.trim().toLowerCase() === candidate);
    if (hit) return hit;
  }
  return "";
}
