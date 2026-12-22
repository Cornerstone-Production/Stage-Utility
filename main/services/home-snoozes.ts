// Home's snoozed attention items, shared by every browser.
//
// Needs attention derives its list in the browser from state Home already
// reads, so the server knows nothing about what a problem IS. It stores only the
// operator's decision about one: this key, at this severity, is handled.
//
// Shared rather than per-browser because the booth and the iPad must agree on
// what is handled -- a problem snoozed at the desk that still shouts on the
// stage tablet gets snoozed again, and again.
//
// "runtime", not "config": a snooze is an observation about this week. A
// restore of a month-old backup must not resurrect last month's decisions.
//
// A snooze lasts until the next service STARTS: pco:live reporting an item
// running after something that was not. Where Planning Center is not configured
// no service is ever announced, so a snooze there lapses after 12 hours; with it,
// a 7-day backstop covers a pco:live that never reaches an item.
//
// The first pco:live this process sees only sets a baseline. A restart in the
// middle of a service must not read as the service starting, or a restart would
// un-snooze everything.
//
// Severity is stored, never compared here: whether a mic that was a warning at
// snooze time is now critical is the widget's call (see attention/snooze.ts),
// because only the widget knows the item's current severity.

import { Refused } from "./refused.js";
import { addBroadcastListener, broadcast } from "./broadcaster.js";
import { DataStore } from "./data-store.js";
import { asPcoLive, serviceStarted } from "./live-service-gate.js";
import type { PcoLiveDTO } from "../types/live.js";
import { plural } from "./plural.js";
import { scrub, scrubError } from "./scrub.js";
import { WriteQueue } from "./write-queue.js";
import {
  HOME_SNOOZES_CHANNEL,
  SNOOZE_KEY,
  SNOOZE_BACKSTOP_MS,
  SNOOZE_MAX,
  SNOOZE_NO_PCO_MS,
  type AttentionSeverity,
  type HomeSnooze,
  type HomeSnoozesState,
} from "../types/home-snoozes.js";
import { armTimeout, cleared } from "./timers.js";

interface SnoozeFile {
  snoozes: HomeSnooze[];
}

/** A body that breaks a rule; the route answers it 400. */
export class SnoozeRefused extends Refused {}

const store = new DataStore<SnoozeFile>("home-snoozes.json", { snoozes: [] }, "runtime");

/** How long an owed save waits before it is tried again. */
export const SAVE_RETRY_MS = 30_000;

function isSeverity(v: unknown): v is AttentionSeverity {
  return v === "critical" || v === "warn";
}

export class HomeSnoozes {
  /** A Map, so a key off the wire is an entry and never a prototype property. */
  private snoozes = new Map<string, HomeSnooze>();
  private rev = 0;
  private loaded = false;
  /** The last pco:live reading, or undefined before the first: the first frame only sets the baseline. */
  private lastLive: PcoLiveDTO | null | undefined = undefined;
  /** Memory holds a clear the file does not: a drop() whose save failed. The next
   *  successful save writes the whole list, so it is retried on every commit,
   *  drop and lapse, and its outcome is logged on [home]. */
  private dirty = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;
  private writes = new WriteQueue();

  state(): HomeSnoozesState {
    return { rev: this.rev, snoozes: [...this.snoozes.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
  }

  /** Load the file and start watching pco:live. Call once, at boot. */
  async start(): Promise<void> {
    const file = await store.load();
    const now = Date.now();
    // A file that is not a list is as bad as a row that is not a snooze: held in
    // memory as none, said on /log, and left on disk until the next save.
    const rows: unknown[] = Array.isArray(file?.snoozes) ? file.snoozes : [];
    if (file?.snoozes != null && !Array.isArray(file.snoozes)) {
      console.warn("[home] home-snoozes.json does not hold a list of snoozes; starting with none");
    }
    const skipped: string[] = [];
    for (const row of rows) {
      const s = row as Partial<HomeSnooze> | null;
      const key = typeof s?.key === "string" ? s.key : null;
      const expiresAt = s?.expiresAt ?? null;
      // Not a snooze: a bad key or severity, or an expiry that is not a time
      // (a hand edit; Math.min over it is NaN). Said below, never silently dropped.
      if (!s || key === null || !SNOOZE_KEY.test(key) || !isSeverity(s.severity) || (expiresAt !== null && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)))) {
        skipped.push(key ?? typeof row);
        continue;
      }
      // A lapsed snooze is the ordinary case, not a bad row.
      if (expiresAt !== null && expiresAt <= now) continue;
      // One past the 7-day backstop, which no snooze is given, is held to it.
      const held = expiresAt === null ? null : Math.min(expiresAt, now + SNOOZE_BACKSTOP_MS);
      this.snoozes.set(key, { key, severity: s.severity, at: Number(s.at) || now, expiresAt: held });
    }
    if (skipped.length > 0) {
      const one = skipped.length === 1;
      const shown = skipped.slice(0, 5).map((k) => k.slice(0, 60)).join(", ") + (skipped.length > 5 ? ", …" : "");
      const detail = `skipped ${plural(skipped.length, "snooze")} in home-snoozes.json that ${one ? "is" : "are"} not valid (${shown}); the file keeps ${one ? "it" : "them"} until the next save`;
      console.warn(`[home] ${scrub(detail)}`);
    }
    this.loaded = true;
    this.armExpiry();
    addBroadcastListener((channel, payload) => {
      if (channel === "pco:live") this.observeLive(payload);
    });
  }

  /**
   * Snooze `key` at `severity`. Saves before it publishes, and throws the write's
   * failure: a snooze that looked saved and was not comes back after a restart.
   */
  async snooze(key: unknown, severity: unknown, pcoConfigured: boolean): Promise<HomeSnooze> {
    if (typeof key !== "string" || !SNOOZE_KEY.test(key)) throw new SnoozeRefused("key must look like source:subject");
    if (!isSeverity(severity)) throw new SnoozeRefused('severity must be "critical" or "warn"');
    const now = Date.now();
    const entry: HomeSnooze = { key, severity, at: now, expiresAt: now + (pcoConfigured ? SNOOZE_BACKSTOP_MS : SNOOZE_NO_PCO_MS) };
    // The cap is checked here, inside the queue, against what is held by the time
    // this turn comes: checked before queueing, two posts at 499 both passed.
    await this.commit(() => {
      if (!this.snoozes.has(key) && this.snoozes.size >= SNOOZE_MAX) {
        throw new SnoozeRefused(`${SNOOZE_MAX} snoozes are already held; unsnooze some first`);
      }
      return new Map(this.snoozes).set(key, entry);
    });
    console.log(`[home] snoozed ${scrub(key)} (${scrub(severity)}) until ${scrub(pcoConfigured ? "next service (7 days at most)" : "12 hours from now")}`);
    return entry;
  }

  /** Returns whether there was a snooze to remove. */
  async unsnooze(key: string): Promise<boolean> {
    if (!this.snoozes.has(key)) return false;
    await this.commit(() => {
      const next = new Map(this.snoozes);
      next.delete(key);
      return next;
    });
    console.log(`[home] unsnoozed ${scrub(key)}`);
    return true;
  }

  private async commit(build: () => Map<string, HomeSnooze>): Promise<void> {
    return this.writes.enqueue(async () => {
      const next = build();
      try {
        await store.save({ snoozes: [...next.values()] });
      } catch (err) {
        console.error("[home] could not save snoozes, NOT recorded:", scrubError(err));
        throw err;
      }
      this.noteSaved();
      this.snoozes = next;
      this.publish();
    });
  }

  /** A save went through: if it was owed from an earlier failure, say it is paid. */
  private noteSaved(): void {
    if (!this.dirty) return;
    this.dirty = false;
    console.log("[home] saved snoozes: the earlier failed save is now on disk");
  }

  /** Retry an owed save with nothing else to do. */
  private async flush(): Promise<void> {
    if (!this.dirty) return;
    await this.writes.enqueue(async () => {
      try {
        await store.save({ snoozes: [...this.snoozes.values()] });
        this.noteSaved();
      } catch (err) {
        console.error("[home] retry of the snooze save failed; will retry:", scrubError(err));
        this.retryLater();
      }
    });
  }

  /** A clear at service start often leaves nothing else to save, so an owed save
   *  gets its own timer rather than waiting for a change that may not come. */
  private retryLater(): void {
    if (this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.flush();
    }, SAVE_RETRY_MS);
    this.retry.unref?.();
  }

  private publish(): void {
    this.rev += 1;
    this.armExpiry();
    broadcast(HOME_SNOOZES_CHANNEL, this.state());
  }

  /** One timer, aimed at the earliest expiry. Every snooze has one: 12 hours, or the 7-day backstop. */
  private armExpiry(): void {
    this.expiry = cleared(this.expiry);
    const times = [...this.snoozes.values()].flatMap((s) => (s.expiresAt === null ? [] : [s.expiresAt]));
    if (times.length === 0) return;
    this.expiry = armTimeout(() => void this.lapse(), Math.min(...times) - Date.now());
    this.expiry.unref?.();
  }

  private async lapse(): Promise<void> {
    const now = Date.now();
    const gone = [...this.snoozes.values()].filter((s) => s.expiresAt !== null && s.expiresAt <= now);
    if (gone.length === 0) {
      await this.flush();
      this.armExpiry();
      return;
    }
    await this.drop((s) => s.expiresAt !== null && s.expiresAt <= now, (n) => `cleared ${plural(n, "snooze")}: lapsed`);
  }

  private observeLive(payload: unknown): void {
    if (!this.loaded) return;
    // The gate's own edge (live-service-gate.ts serviceStarted), the one
    // automation's "Service goes live" fires on: Live opened past SERVICE END,
    // or stepped back above it, is not a service starting.
    const next = asPcoLive(payload);
    const before = this.lastLive;
    this.lastLive = next;
    if (before === undefined || !serviceStarted(before, next) || this.snoozes.size === 0) return;
    void this.drop(() => true, (n) => `cleared ${plural(n, "snooze")}: service started`);
  }

  /**
   * Remove keys from a listener or timer, which has no caller to hand a failure
   * to. The memory is updated either way (the service has started; the snoozes
   * are over) and the failed write is named on /log and marked owed (`dirty`):
   * the next commit, drop or lapse saves the whole file again and says so.
   */
  private async drop(which: (s: HomeSnooze) => boolean, why: (n: number) => string): Promise<void> {
    // Built INSIDE the queue, from what is held by the time this turn comes: a
    // snooze committed while this waited must not be dropped with its 201 sent.
    let count = 0;
    await this.writes
      .enqueue(async () => {
        const next = new Map(this.snoozes);
        for (const [k, v] of this.snoozes) if (which(v)) next.delete(k);
        count = this.snoozes.size - next.size;
        try {
          await store.save({ snoozes: [...next.values()] });
          this.noteSaved();
        } catch (err) {
          console.error("[home] could not save snoozes after clearing them; will retry:", scrubError(err));
          this.dirty = true;
          this.retryLater();
        }
        this.snoozes = next;
      });
    if (count === 0) return;
    this.publish();
    console.log(`[home] ${scrub(why(count))}`);
  }
}

export const homeSnoozes = new HomeSnoozes();
