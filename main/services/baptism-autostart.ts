// Decide whether a plan item going live should start a phase of the baptism timer.
//
// Two triggers, because the two ends of a baptism differ in how stable they are:
//
//   testimonies  happen during an item named the same every week ("Baptism
//                Stories"), so a keyword finds it with no weekly setup
//   baptisms     happen during whichever songs are on that week, so no keyword can
//                ever find them — that end is bound to a specific item per plan
//
// Binding both ends also fixes an accuracy problem rather than papering over it.
// Between the testimonies and the baptisms there is usually several minutes of
// vows, prayer and preaching; with only a manual "start baptisms" button that gap
// lands on whichever person is timing. Started from the item the baptisms actually
// happen during, it belongs to neither phase.

import { isRecord } from "../types/is-record.js";
import type { BaptismAutoStart, BaptismTriggers } from "../types/stage.js";

/** Off until someone turns it on: a timer that starts itself unasked during a service is worse than one that has to be started. */
export const DEFAULT_BAPTISM_AUTO_START: BaptismAutoStart = { enabled: false, testimonyKeyword: "baptism stories" };

/**
 * The stored keyword rule as a whole one, or the default when what is stored is not (a restored or
 * hand-edited file with no keyword, say). A half-formed rule is not read as half on: it reads as not
 * configured, so nothing starts the timer that the operator never set up.
 */
export function readBaptismAutoStart(stored: unknown): BaptismAutoStart {
  if (isRecord(stored) && typeof stored.enabled === "boolean" && typeof stored.testimonyKeyword === "string") {
    return { enabled: stored.enabled, testimonyKeyword: stored.testimonyKeyword };
  }
  return { ...DEFAULT_BAPTISM_AUTO_START };
}

/** What the timer should do when an item goes live. */
export type AutoAction = "start-testimonies" | "start-baptisms" | null;

export interface AutoStartInput {
  /** The item that just went live. */
  itemId: string | null | undefined;
  itemTitle: string | null | undefined;
  /** The timer's phase right now. */
  phase: "idle" | "testimony" | "baptism";
  /** Per-plan bindings, if this plan has any. */
  triggers: BaptismTriggers | null | undefined;
  /** The keyword rule, if configured and enabled. */
  auto: BaptismAutoStart | null | undefined;
}

/**
 * The action an item going live should cause, or null for "leave the timer alone".
 *
 * Deliberately conservative. It only ever moves the timer FORWARD from idle into
 * testimonies, or from testimonies into baptisms — the two transitions an operator
 * would otherwise be making by hand at the same moment they are advancing PCO.
 * It never restarts, never rewinds, and never fires while the phase it would start
 * is already running, so a re-fired item or a PCO re-sync cannot wipe a session
 * that is underway.
 */
export function autoStartAction(input: AutoStartInput): AutoAction {
  const { itemId, itemTitle, phase, triggers, auto } = input;

  // Baptisms first: it is the more specific rule, and the item bound to it could in
  // principle also match the testimony keyword.
  if (phase === "testimony" && triggers?.baptismItemId && itemId && triggers.baptismItemId === itemId) {
    return "start-baptisms";
  }

  if (phase !== "idle") return null; // already running; nothing else may interrupt

  if (triggers?.testimonyItemId && itemId && triggers.testimonyItemId === itemId) {
    return "start-testimonies";
  }

  const { enabled, testimonyKeyword } = readBaptismAutoStart(auto);
  const keyword = enabled ? testimonyKeyword.trim().toLowerCase() : "";
  if (keyword && (itemTitle ?? "").toLowerCase().includes(keyword)) {
    return "start-testimonies";
  }

  return null;
}
