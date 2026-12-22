// The Rebuild from raw logic, shared with the save-failure entry's own Rebuild.

import type { BaptismRebuildOutcome } from "@main/services/history-edit";

import { errorMessage } from "@main/services/errors";
import { invoke, type ApiError } from "../../../lib/api";
import { toast, confirm } from "../../../components/ui";
import { fmtDate } from "../../../main/use-baptism-state";
import type { LiveCheck, LiveStatus } from "./use-service-live";
import { logFailure } from "../../../lib/report-failure";

const STARTED_AGAIN = "This service started recording again — rebuild once it ends";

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
   * Set only by a save-failure entry's Rebuild (the header's rebuilds a whole service
   * and has no ONE session to answer for). A 200 whose `restoredIds` lacks it reports
   * that plainly: a full or read-only disk can drop the `finish` row itself, leaving
   * the raw rows with no finished copy of this session.
   */
  sessionId?: string;
}): Promise<void> {
  if (!(await confirmBaptismRebuild(args.targetLabel))) return;
  // The confirm can sit open until the target starts recording, and posting into that
  // is a race the operator did not cause. Only an outright "live" refuses here: "failed"
  // or a slow "not live" do not hold back a POST the server refuses on its own if it must.
  if ((await args.liveCheck.recheck()) === "live") {
    toast.error(STARTED_AGAIN);
    return;
  }
  try {
    const out = await invoke<BaptismRebuildOutcome>("baptism:rebuild", { serviceKey: args.serviceKey });
    // Always, even when the "baptism:rebuilt" push will reload the same list: a push
    // lost to an SSE reconnect must not leave Past sessions showing the old list.
    args.onRebuilt();
    if (args.sessionId && !out.restoredIds.includes(args.sessionId)) {
      toast.error("The raw rows hold no finished copy of this session — copy the report now");
      return;
    }
    toast.success(describeBaptismRebuild(out));
  } catch (e) {
    // Two opposite reasons both answer 409 (ServiceIsLiveError, NoRawRowsError), so tell
    // them apart by `code`: treating every 409 as "started recording again" flipped the
    // button to "still recording" for a service recorded before the raw layer existed
    // (a timeline record but no baptism.csv), re-enabling it 30 seconds later to repeat.
    const code = (e as ApiError)?.code;
    if (code === "live") {
      // The recheck narrows the race but cannot close it: the service can start
      // recording between that check and this POST landing. Reflect it without
      // another round trip.
      args.liveCheck.markLive();
      toast.error(STARTED_AGAIN);
      return;
    }
    // no-raw-rows is not a liveness problem: leave the button as it was.
    toast.error(code === "no-raw-rows" ? errorMessage(e) : `Rebuild failed: ${errorMessage(e)}`);
    logFailure("baptism", "rebuild", e);
  }
}
