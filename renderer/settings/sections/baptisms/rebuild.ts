// The Rebuild from raw logic, shared with the save-failure entry's own Rebuild.

import type { BaptismRebuildOutcome } from "@main/services/history-edit";

import { errorMessage } from "@main/services/errors";
import { invoke, type ApiError } from "../../../lib/api";
import { toast, confirm } from "../../../components/ui";
import { fmtDate } from "../../../main/use-baptism-state";
import type { LiveCheck, LiveStatus } from "./use-service-live";
import { logFailure } from "../../../lib/report-failure";

/**
 * What a baptism-only rebuild did, in a sentence. `kept` and `newer` are distinct
 * on purpose: `kept` was never touched by these rows; `newer` matched, but the
 * store's copy won as a later correction.
 */
export function describeBaptismRebuild(out: BaptismRebuildOutcome): string {
  const parts = [`${out.updated} updated`, `${out.added} added`];
  if (out.newer > 0) parts.push(`${out.newer} newer than their rows`);
  if (out.disagreeing > 0) parts.push(`${out.disagreeing} disagreeing with the rows`);
  if (out.invalid > 0) parts.push(`${out.invalid} could not be read`);
  if (out.kept > 0) parts.push(`${out.kept} left alone`);
  // A rebuild never evicts (baptismStore.mergeRebuilt): at the cap it stops adding, and says so.
  if (out.full > 0) parts.push(`the store is full, so ${out.full} were not added`);
  return `Rebuilt from raw: ${parts.join(", ")}`;
}

/**
 * Why Rebuild from raw is disabled, or `null`. Each reason stays distinct: merging
 * them would send an operator to reload a fine page, hunt a recording a session
 * predates, or wait out a recording that already ended.
 */
export function baptismRebuildDisabledReason(args: {
  targetServiceKey: string | null;
  liveStatus: LiveStatus;
  sessionsLoadFailed: boolean;
  mostRecentSession: { serviceKey?: string | null } | null;
}): string | null {
  if (args.targetServiceKey != null) {
    switch (args.liveStatus) {
      case "live":
        return "This service is still recording — rebuild once it ends";
      case "checking":
        return "Checking whether this service is still recording…";
      case "failed":
        return "Could not check whether this service is still recording — try again shortly";
      case "not-live":
        return null;
    }
  }
  if (args.sessionsLoadFailed) return "Past sessions could not be loaded — reload the page and try again";
  if (args.mostRecentSession) return "The most recent session has no linked service to rebuild from";
  return "Nothing has been recorded yet — there is no service to rebuild";
}

/** How the confirm dialog names its target; shared by the header and each save-failure entry (which has a date but no title). */
export function rebuildTargetLabel(title: string | null, date: string | null): string {
  return title && date ? `${title} (${fmtDate(date)})` : (title ?? (date ? fmtDate(date) : "this service"));
}

async function confirmBaptismRebuild(targetLabel: string): Promise<boolean> {
  return confirm({
    title: "Rebuild from raw?",
    message:
      `Recomputes ${targetLabel}'s baptism sessions from the presses recorded in the data archive. ` +
      "Existing sessions are updated, or added to if the rows have one the store does not — never " +
      "deleted, even one these rows cannot reproduce (a session removed from Past sessions can come back).",
    confirmLabel: "Rebuild",
    destructive: true,
  });
}

/**
 * Confirm, recheck liveness, POST /api/baptism/rebuild, report: the one place that
 * posts it. `liveCheck` is the CALLER's own useServiceLive(): the header's target
 * and a failed entry's serviceKey are different questions.
 */
export async function runBaptismRebuild(args: {
  serviceKey: string;
  targetLabel: string;
  liveCheck: LiveCheck;
  onRebuilt: () => void;
  /**
   * Set only by a save-failure entry's Rebuild. A 200 whose `restoredIds` lacks it
   * reports that plainly: a full or read-only disk can drop the `finish` row too.
   */
  sessionId?: string;
}): Promise<void> {
  if (!(await confirmBaptismRebuild(args.targetLabel))) return;
  // The confirm can sit open until the target starts recording. Only an outright
  // "live" refuses here; the server refuses on its own if it has to.
  if ((await args.liveCheck.recheck()) === "live") {
    toast.error("This service started recording again — rebuild once it ends");
    return;
  }
  try {
    const out = await invoke<BaptismRebuildOutcome>("baptism:rebuild", { serviceKey: args.serviceKey });
    // Always, in case the "baptism:rebuilt" push was lost to an SSE reconnect.
    args.onRebuilt();
    if (args.sessionId && !out.restoredIds.includes(args.sessionId)) {
      toast.error("The raw rows hold no finished copy of this session — copy the report now");
      return;
    }
    toast.success(describeBaptismRebuild(out));
  } catch (e) {
    // Two opposite reasons both answer 409 (ServiceIsLiveError, NoRawRowsError):
    // tell them apart by `code`.
    const code = (e as ApiError)?.code;
    if (code === "live") {
      // The recheck narrows the race but cannot close it.
      args.liveCheck.markLive();
      toast.error("This service started recording again — rebuild once it ends");
      return;
    }
    if (code === "no-raw-rows") {
      // Not a liveness problem: leave the button as it was.
      toast.error(errorMessage(e));
      logFailure("baptism", "rebuild", e);
      return;
    }
    toast.error(`Rebuild failed: ${errorMessage(e)}`);
    logFailure("baptism", "rebuild", e);
  }
}
