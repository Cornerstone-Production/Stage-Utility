// automation-plan-times.ts — which plan time falls due in a tick's window.
//
// PURE. The live poller's `serverNow` values form contiguous, non-overlapping
// windows, so a half-open `(from, to]` test fires exactly once per plan time with
// no stored state — the same technique pco.item-due uses, and the reason a
// "before rehearsal" trigger needs no bookkeeping to avoid firing twice.

import type { PlanTimeDTO } from "../types/stage.js";

/** Does `due` fall in the half-open window `(from, to]`? False on any non-finite bound or a window that is not forward. */
export function dueInWindow(due: number, from: number, to: number): boolean {
  return Number.isFinite(from) && Number.isFinite(to) && to > from && due > from && due <= to;
}

/**
 * The first plan time whose lead-time moment falls in `(fromMs, toMs]`.
 *
 * @param leadMinutes how far ahead of the time to fire.
 * @param timeTypes PCO `time_type` values to consider; empty means any.
 *
 * Fails CLOSED on anything malformed — a backwards window, an unset lead time, an
 * unparseable date. A trigger that guesses is worse than one that does not fire.
 */
export function planTimeDueIn(
  times: PlanTimeDTO[],
  fromMs: number,
  toMs: number,
  leadMinutes: number,
  timeTypes: string[],
): PlanTimeDTO | null {
  const lead = Number(leadMinutes);
  if (!Number.isFinite(lead)) return null;

  const wanted = new Set((timeTypes ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));

  for (const t of times ?? []) {
    if (wanted.size > 0 && !wanted.has(String(t?.timeType ?? "").toLowerCase())) continue;
    if (dueInWindow(Date.parse(t?.startsAt ?? "") - lead * 60_000, fromMs, toMs)) return t;
  }
  return null;
}
