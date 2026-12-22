// Reading a `target` off a request body.
//
// Shared by view-routes (POST …/slots) and preset-routes (POST …/apply): both
// choose which of a service type's two boards a write lands on, and the last
// time this repo had a validator in two route files the copies drifted.

import type { SlotsTarget } from "./slots-store.js";
import { slotListProblem } from "./slot-shape.js";
import { isPcoId } from "./field-rules.js";

/** Distinguishable from `undefined` — a target that was SENT and is malformed is
 *  a client error, where an absent one means "wherever a plain save goes". */
export const INVALID_TARGET = Symbol("invalid slots target");

export const TARGET_ERROR =
  'body.target must be { kind: "default", serviceTypeId } or { kind: "plan", planId, serviceTypeId, sortDate? }, with Planning Center ids and a sortDate that is a date';

/** A plan's sort_date as Planning Center writes it: a date, and short. */
function isSortDate(v: unknown): v is string {
  return typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
}

/**
 * Validate an optional `body.target`.
 *
 * Narrowed to literals rather than cast: `as` asserts a shape without proving
 * it, and this value chooses which of two boards a save overwrites — the one
 * place where guessing wrong silently rewrites a service type's standing board
 * with one week's exception.
 */
export function readSlotsTarget(v: unknown): SlotsTarget | undefined | typeof INVALID_TARGET {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object") return INVALID_TARGET;
  const t = v as Record<string, unknown>;
  // Planning Center ids, and nothing else: each is a key in slots.json, and a
  // plan id the server cannot check (Planning Center unreachable) is stored
  // as sent and never pruned.
  if (!isPcoId(t.serviceTypeId)) return INVALID_TARGET;
  if (t.kind === "default") return { kind: "default", serviceTypeId: t.serviceTypeId };
  if (t.kind === "plan" && isPcoId(t.planId)) {
    const sortDate = t.sortDate ?? null;
    if (sortDate !== null && !isSortDate(sortDate)) return INVALID_TARGET;
    return { kind: "plan", planId: t.planId, serviceTypeId: t.serviceTypeId, sortDate };
  }
  return INVALID_TARGET;
}

/** What is wrong with `body.slots`, or null: a list of slots the server will
 *  store (slot-shape.ts's write check). One rule for every route that takes
 *  slots, so a route cannot store what another refuses. */
export function slotsBodyProblem(v: unknown): string | null {
  const problem = slotListProblem(v);
  return problem ? `body.slots ${problem}` : null;
}
