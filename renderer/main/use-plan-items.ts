import { useCallback, useEffect, useRef, useState } from "react";

import { invoke, onNotification } from "../lib/api";
import { logReadFailure } from "../lib/client-log";

export interface PlanItemsStatus {
  /** Kept across a failed refetch of the same plan, never another plan's. */
  value: PlanItemsDTO | null;
  /** False until a read answers; null before then is not "no plan". */
  known: boolean;
  /** The server answers an unconfigured PCO with an empty rundown, so null after a read means it failed. */
  failed: boolean;
}

const UNKNOWN: PlanItemsStatus = { value: null, known: false, failed: false };

/** How long a failed read waits before it is tried again: the pace the ServiceCue pages poll at. */
const RETRY_AFTER_FAILURE_MS = 60_000;

/**
 * The active plan's rundown (items + note-category columns), whether it has
 * answered and whether the last read failed. Reads on mount and on each live plan
 * change. A plan change drops the rundown unless it is the new plan's; only the
 * latest read lands.
 *
 * @param enabled Off reads nothing but keeps tracking the plan, so switching on
 *   reads once.
 * @param retryMs A failed read retries, or a wall that booted offline shows the
 *   error until next week. Overridable for tests.
 */
export function usePlanItemsStatus(enabled = true, retryMs = RETRY_AFTER_FAILURE_MS): PlanItemsStatus {
  const [answer, setAnswer] = useState<{ value: PlanItemsDTO | null; failed: boolean } | null>(null);
  const planRef = useRef<string | null | undefined>(undefined);
  const latest = useRef(0);
  // Whether the current outage has been put on /log: the first failure says so,
  // the retries every minute after it do not, and an answer ends the outage.
  const outageLogged = useRef(false);

  const fetchItems = useCallback(() => {
    if (!enabled) return;
    const mine = ++latest.current;
    invoke<PlanItemsDTO>("pco:getPlanItems")
      .then((d) => {
        if (mine !== latest.current) return;
        outageLogged.current = false;
        setAnswer({ value: d, failed: false });
      })
      .catch((err: unknown) => {
        if (mine !== latest.current) return;
        if (!outageLogged.current) {
          outageLogged.current = true;
          logReadFailure("plan-items", "the plan's rundown (retrying every minute)", err);
        }
        setAnswer((prev) => ({ value: prev?.value ?? null, failed: true }));
      });
  }, [enabled]);

  useEffect(() => {
    fetchItems();
  }, [fetchItems]);

  // Every failure is a new `answer`, so a retry that fails again re-arms this.
  // Switched off, the timer still fires but `fetchItems` reads nothing.
  useEffect(() => {
    if (!answer?.failed) return;
    const t = setTimeout(fetchItems, retryMs);
    return () => clearTimeout(t);
  }, [answer, fetchItems, retryMs]);

  useEffect(() => {
    // A hydrated replay only seeds planRef; the mount read covers it.
    return onNotification("stage:state-changed", (p, replayed) => {
      const pid = (p as StageState | null)?.planId ?? null;
      if (pid === planRef.current) return;
      planRef.current = pid;
      if (replayed) return;
      // Kept only when it already is this plan's (the mount read racing the first push).
      setAnswer((prev) => (prev && !prev.failed && prev.value?.planId === pid ? prev : null));
      fetchItems();
    });
  }, [fetchItems]);

  return answer ? { value: answer.value, known: true, failed: answer.failed } : UNKNOWN;
}

/** The rundown alone, for callers that draw nothing from a missing one — the
 *  baptism triggers panel hides, and the inspector says what appears once a
 *  plan is loaded. */
export function usePlanItems(enabled = true): PlanItemsDTO | null {
  return usePlanItemsStatus(enabled).value;
}
