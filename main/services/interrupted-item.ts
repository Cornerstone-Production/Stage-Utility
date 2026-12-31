// interrupted-item.ts — the item that was on air when the server stopped, and when it ended.
//
// A recorder closes an item when it sees the next one go live. One that changed while the
// server was down has nobody to close it, so the first tick after the restart does, by these
// rules. Pure: the recorders act on the answer (ItemRecorder in service-recorder.ts).

import type { PlanItemDTO } from "../types/stage.js";

export interface Run {
  itemId: string;
  startedAt: string;
  endedAt: string | null;
  endEstimated?: true;
}

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * The run that was on air when the record was last written: one still open, or the one the
 * close at start ended on an estimate (reconcile-records.ts), when nothing in the record is
 * later than that end. Null when the last item had ended before the server stopped.
 */
export function interruptedRun<T extends Run>(items: readonly T[]): T | null {
  const newestFirst = [...items].reverse();
  const open = newestFirst.find((it) => !it.endedAt);
  if (open) return open;
  let latest = -Infinity;
  for (const it of items) for (const t of [ms(it.startedAt), ms(it.endedAt)]) if (t > latest) latest = t;
  return newestFirst.find((it) => it.endEstimated && ms(it.endedAt) >= latest) ?? null;
}

/** The plan's items between two of its items, headers left out: what may have come and gone. */
export function plannedBetween(plan: readonly Pick<PlanItemDTO, "id" | "title" | "itemType">[], fromId: string, toId: string): string[] {
  const from = plan.findIndex((p) => p.id === fromId);
  const to = plan.findIndex((p) => p.id === toId);
  if (from < 0 || to < 0) return [];
  return plan.slice(from + 1, to).filter((p) => p.itemType !== "header").map((p) => p.title);
}

export interface InterruptedEnd {
  iso: string;
  /** False when it is Planning Center's own start of the item that followed. */
  estimated: boolean;
  /** Is there a length to give? False when the server never saw the item live after its start. */
  measured: boolean;
}

/**
 * When an interrupted run ended. The next item's start, as Planning Center gives it, when that
 * is after this run's own start and not after now, and the next item followed directly. It did
 * not when a planned item lies between the two, or the server came back to nothing running:
 * that start is then not this run's end. Otherwise the last moment the server knows the run was
 * live, never past a start that can be believed. A clock behind the run's start decides nothing.
 */
export function interruptedEnd(run: Run, next: { liveStartAt: string | null; followed: boolean; lastSeenAt?: string; nowMs: number }): InterruptedEnd {
  const startMs = ms(run.startedAt);
  const nextMs = ms(next.liveStartAt);
  const believable = nextMs > startMs && nextMs <= next.nowMs;
  if (believable && next.followed) return { iso: new Date(nextMs).toISOString(), estimated: false, measured: true };
  const seen = [ms(next.lastSeenAt), ms(run.endedAt), startMs].filter(Number.isFinite);
  const lastMs = seen.length > 0 ? Math.max(...seen) : next.nowMs;
  const seenMs = believable ? Math.min(lastMs, nextMs) : lastMs;
  return { iso: new Date(seenMs).toISOString(), estimated: true, measured: seenMs > startMs };
}
