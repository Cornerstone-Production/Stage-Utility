// calendar-broadcaster.ts — the month grid, pushed instead of polled.
//
// One server timer refreshes the month grids, and only changes are broadcast.
// Key the payload by view id because views filter differently, and omit per-fetch values so identical grids compare equal.

import { onAppTimeZoneChange } from "./app-timezone.js";
import { broadcast, channelHasSubscribers } from "./broadcaster.js";
import { errorMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import { stageController } from "./stage-controller.js";
import type { CalendarGrid } from "../types/calendar.js";
import { CALENDAR_REFRESH_MS } from "../types/calendar.js";
import { clearedInterval } from "./timers.js";

/** The SSE channel. Also listed in renderer/lib/sse-channels.ts (hydrated, because
 *  a calendar is state) and in automation-coverage.test.ts's BROADCAST_CHANNELS. */
export const CALENDAR_CHANNEL = "calendar:grid";

/**
 * How often the server re-reads Planning Center. ONE read for the building,
 * however many walls are showing it.
 *
 * The period lives in types/calendar.ts because the calendar client's cache TTL
 * is derived from it. Written out separately in both places, they were both
 * three minutes — and a cache entry stamped when its read COMPLETES outlives a
 * tick exactly three minutes later, so every other tick was served the cache and
 * the real interval was six minutes. The TTL is now a minute shorter than this
 * by construction.
 */
const REFRESH_MS = CALENDAR_REFRESH_MS;

/** What one view's read did. A view that failed keeps its last good grid. */
export interface CalendarRefreshFailure {
  viewId: string;
  message: string;
}

class CalendarBroadcaster {
  private latest: Record<string, CalendarGrid> = {};
  /** Structural signature of `latest`, for the change test below. */
  private signature = "";
  private timer: NodeJS.Timeout | null = null;
  /** The read that is running, if one is. See refresh(). */
  private inFlight: Promise<CalendarRefreshFailure[]> | null = null;
  /** A refresh asked for while one was running. ONE trailing pass, however many
   *  arrived — they all want the same thing, which is the current month. */
  private trailingWanted = false;
  /** Whether any of the coalesced callers needed the subscriber gate skipped. */
  private pendingForce = false;

  constructor() {
    // A new organization's events, or the same events in another zone's day
    // buckets, are not what the walls hold. Not forced: with no wall showing a
    // calendar there is nothing to repaint, and the gate still applies.
    stageController.onCalendarInputsChange((reason) => this.refreshInBackground(reason));
    onAppTimeZoneChange(() => this.refreshInBackground("time zone change"));
  }

  /** Latest grids by view id — the hello burst's snapshot, so a display opened
   *  mid-month is not blank until something happens to change. */
  getLatest(): Record<string, CalendarGrid> {
    return this.latest;
  }

  /** Start a refresh without waiting and log the returned view failures. The terminal catch logs whole-call failures because a timer tick has no caller. */
  refreshInBackground(reason: string, force = false): void {
    void this.refresh(force)
      .then((failed) => {
        for (const f of failed) {
          console.warn(`[calendar] view ${scrub(f.viewId)} could not be refreshed (${scrub(reason)}): ${scrubCause(f.message)}`);
        }
      })
      .catch((err: unknown) => {
        console.error(`[calendar] refresh (${scrub(reason)}) failed outright: ${scrubCause(errorMessage(err))}`);
      });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.refreshInBackground("timer"), REFRESH_MS);
    // An idle timer must not hold the process open.
    this.timer.unref?.();
  }

  stop(): void {
    this.timer = clearedInterval(this.timer);
  }

  /**
   * One read at a time. Overlapping calls fold into one trailing pass, and all callers resolve after the last pass.
   * force skips the subscriber gate for filter edits and stays set across the fold.
   * Returns the views that failed, for the caller to log.
   */
  async refresh(force = false): Promise<CalendarRefreshFailure[]> {
    this.pendingForce ||= force;
    if (this.inFlight) {
      this.trailingWanted = true;
      return await this.inFlight;
    }
    this.inFlight = this.refreshUntilQuiet();
    return await this.inFlight;
  }

  /** Read, and read once more if anything asked while that was happening. */
  /** Clears inFlight in the same step as the last trailing check, so a refresh
   *  arriving after it starts a pass rather than awaiting a finished one. */
  private async refreshUntilQuiet(): Promise<CalendarRefreshFailure[]> {
    try {
      for (;;) {
        this.trailingWanted = false;
        const force = this.pendingForce;
        this.pendingForce = false;
        const failed = await this.readAndBroadcast(force);
        if (!this.trailingWanted) return failed;
        console.log("[calendar] a refresh arrived while one was running — folding it into one more pass");
      }
    } finally {
      this.inFlight = null;
    }
  }

  private async readAndBroadcast(force: boolean): Promise<CalendarRefreshFailure[]> {
    if (!force && !channelHasSubscribers(CALENDAR_CHANNEL)) return [];

    const views = stageController.getState().views.filter((v) => v.kind === "calendar");
    const next: Record<string, CalendarGrid> = {};
    const failed: CalendarRefreshFailure[] = [];

    for (const view of views) {
      try {
        next[view.id] = await stageController.getCalendarGrid(view.id);
      } catch (err) {
        // Keep the last good month and return the failure.
        const previous = this.latest[view.id];
        if (previous) next[view.id] = previous;
        failed.push({ viewId: view.id, message: errorMessage(err) });
      }
    }

    // The JSON signature compares fresh days arrays by content and doubles as the serialized payload.
    const signature = JSON.stringify(next);
    this.latest = next;
    if (signature === this.signature) return failed;
    this.signature = signature;
    broadcast(CALENDAR_CHANNEL, next, signature);
    return failed;
  }
}

export const calendarBroadcaster = new CalendarBroadcaster();
