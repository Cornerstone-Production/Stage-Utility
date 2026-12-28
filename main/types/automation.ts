// Types for the automation engine — "when X happens in Stage, do Y to a device".

import { isOneLine } from "./is-record.js";
import type { PvpLayerDTO } from "./pvp.js";

/** The longest rule name: one line, as it is listed in Automation and read to Home Assistant. */
export const MAX_RULE_NAME = 120;

/** Why `name` is not a rule name a save takes (text, not blank, one line of at most MAX_RULE_NAME), or null. */
export function ruleNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || !name.trim()) return "a rule name must be text that is not blank";
  return isOneLine(name.trim(), MAX_RULE_NAME) ? null : `a rule name must be one line of at most ${MAX_RULE_NAME} characters`;
}

/** A typed parameter on a trigger, condition or action — renders a form field. */
export interface ParamDef {
  key: string;
  label: string;
  /** "key-value" renders a small two-column table and stores a JSON object string,
   *  so the param shape stays Record<string, string | number>. Used where an
   *  operator must type exact external names (Dante channels) that no template can
   *  safely generate. */
  type: "number" | "string" | "enum" | "multi-enum" | "key-value";
  min?: number;
  max?: number;
  /** A "number" that is a count, an index or a coordinate: 1.5 is not one. Checked
   *  wherever params are, so a rule save and a console press refuse it alike. */
  integer?: boolean;
  options?: { value: string; label: string }[];
  /** Options that can only be known at runtime (targets, service types, commands). */
  optionsFrom?:
    | "rosstalk-targets"
    | "rosstalk-commands"
    | "osc-targets"
    | "service-types"
    | "displays"
    | "plan-items"
    | "propresenter-instances"
    | "propresenter-macros"
    | "message-groups"
    | "resi-encoders";
  optional?: boolean;
  /** What a blank "enum" stands for. The field shows it and has no blank choice,
   *  and the action reads a blank as it. Declare the param `optional` too: a
   *  blank is valid, not unset. */
  default?: string;
  /** A "multi-enum" choice that stands for everything and cannot be picked beside
   *  another ("Everyone" next to a group). Saving both is a Needs setup issue
   *  carrying `message`. */
  exclusiveChoice?: { value: string; message: string };
  help?: string;
  /** Column headings for a "key-value" param. */
  keyLabel?: string;
  valueLabel?: string;
}

export interface TriggerDef {
  id: string;
  label: string;
  /** Broadcast channel to watch, or "clock" for the internal timer. */
  channel: string;
  params: ParamDef[];
  /**
   * PURE. Did this fire on the transition prev -> next?
   * MUST return false when `prev` is null — that is the restart guard.
   */
  didFire(prev: unknown | null, next: unknown, params: Record<string, unknown>, now: number): boolean;
  /** One line for the picker: when this fires. Required, so a new trigger cannot
   *  be written without it — a picker row with no description is a row nobody
   *  can tell from its neighbour. */
  help: string;
}

export interface ConditionDef {
  id: string;
  label: string;
  /**
   * The broadcast channel whose snapshot this reads, or null when it reads
   * nothing a producer can throttle (the clock, the current service type).
   *
   * Conditions are PULLED at the moment a rule fires, so they never appear on
   * the bus and the trigger-channel demand loop cannot see them — a rule that
   * triggers on PCO and merely ASKS about a ProVideoPlayer layer would read a
   * snapshot at the idle cadence. automation-engine.ts registers demand by
   * iterating this registry, so the answer lives on the definition.
   *
   * Required, and nullable rather than optional, so a new condition cannot be
   * written without deciding: a hand-maintained table beside the registry lost
   * five entries with the whole suite green.
   */
  channel: string | null;
  params: ParamDef[];
  /** Does this qualifier hold right now? Invalid stored values may also be reported to the caller. */
  holds(ctx: ConditionCtx, params: Record<string, unknown>, now: number, onInvalid?: () => void): boolean;
  /** One line for the picker: when this holds. Required for the reason a
   *  trigger's is. */
  help: string;
}

/** The current-state snapshot conditions are evaluated against. */
export interface ConditionCtx {
  /** The live snapshot, or null when Planning Center has not been read.
   *  `startsAtMs` is when a countdown ("preservice") counts down to, null in any
   *  other mode — what `service.is-not-live` needs to tell "an hour before" from
   *  "next week" (live-service-gate.ts countdownStartMs). `running` is the
   *  gate's serviceRunning, the reading the recorders close on: in an item and
   *  not parked past SERVICE END. Worked out by the engine, so this file
   *  imports nothing but types. */
  pcoLive: { mode: string; running: boolean; serviceTimeId: string | null; startsAtMs: number | null } | null;
  /** Whether the Planning Center integration is set up at all. A null `pcoLive`
   *  means "cannot be read" only if it is; otherwise there is nothing to read and
   *  a cue must not be refused forever. */
  pcoConfigured: boolean;
  serviceTypeId: string | null;
  /** Connection state per integration id, for the `<id>.is-connected` conditions. */
  integrations: Record<string, string>;
  /** Whether each recorder is rolling right now, for the `is-recording` conditions. */
  obsRecording: boolean;
  reaperRecording: boolean;
  /** Whether each streaming platform is on air right now. */
  resiStreaming: boolean;
  youtubeStreaming: boolean;
  /** Current baptism-timer phase, or null when the timer has never run. */
  baptismPhase: string | null;
  /** ProVideoPlayer's layers as of the last poll, or null when the integration
   *  is off or has never connected. Null and empty are DIFFERENT: null is "we do
   *  not know", and every PVP condition declines to hold on it — an unreachable
   *  machine must not make "the workspace has nothing on screen" true. */
  pvpLayers: PvpLayerDTO[] | null;
}

export interface ActionResult {
  ok: boolean;
  detail: string;
}

export interface ActionDef {
  id: string;
  label: string;
  params: ParamDef[];
  /** NEVER throws — a failure is a returned result, so one bad provider cannot
   *  stop the engine or block other rules. */
  run(params: Record<string, unknown>, ctx: { simulate: boolean }): Promise<ActionResult>;
  /** One line for the picker: what this does. Required for the reason a
   *  trigger's is. */
  help: string;
}

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { id: string; params: Record<string, string | number> };
  conditions: { id: string; params: Record<string, string | number> }[];
  action: { id: string; params: Record<string, string | number> };
  /** Seconds since this rule last fired before it may fire again. */
  cooldownSec: number;
  /** Fire at most once per service occurrence, the one History records the
   *  service under (see serviceOccurrence in service-key.ts). */
  oncePerService: boolean;
  /**
   * A CALLED cue must be asked twice.
   *
   * Only meaningful with the `call.by-name` trigger: the first call answers 202
   * with a short-lived token and does nothing, and a second call carrying that
   * token executes. For the cue that kills the projectors, said out loud, in a
   * room where a voice assistant can mishear.
   *
   * Optional because every rule persisted before this existed lacks it, and
   * absent means false — the safe reading is "no extra step", not "silently
   * refuse to run".
   */
  confirmRequired?: boolean;
  /**
   * Set when the rule was made from a Button and exists for it alone: the view the
   * Button is on (`"home"` for Home) and the Button's object id.
   *
   * Only ever on a Called-by-name rule, because a Button is bound to a cue: any
   * other trigger would read Not set on the Button. The rules routes refuse it.
   * When the Button goes the rule is KEPT, never deleted (see button-ownership.ts),
   * and the rules list says so with a computed `ownerMissing` that is not stored.
   * Absent on a rule somebody wrote by hand, which is nearly all of them.
   */
  ownedBy?: OwnedBy;
}

/** The Button a rule belongs to. */
export interface OwnedBy {
  viewId: string;
  objectId: string;
}

/**
 * What became of one evaluation of a rule.
 *
 * `skipped` is not a suppression: nothing stopped the rule, the device was
 * already in the state the call asked for and pressing would have been the
 * wrong thing to do. It is its own outcome so an operator reading the activity
 * log can tell "Home Assistant asked again and we did nothing" from
 * "a condition refused it".
 */
export type AutomationOutcome =
  | "fired"
  | "failed"
  | "simulated"
  | "suppressed"
  | "skipped"
  | "condition-not-met";

export interface AutomationLogEntry {
  at: string;
  ruleId: string;
  ruleName: string;
  triggerId: string;
  actionId: string;
  outcome: AutomationOutcome;
  /** The resolved action detail, or the suppression reason. */
  detail: string;
  /**
   * The label of the token that CALLED this rule, when a call is what ran it.
   *
   * Absent for anything the engine fired itself. A cue turns real gear on and
   * off from outside the building; "which of them did that" has to survive in
   * the log, and the token label is the only identity a caller has.
   */
  caller?: string;
}

export interface AutomationSettings {
  simulate: boolean;
  /** Panic — disables every rule regardless of its own enabled flag. */
  disarmed: boolean;
}
