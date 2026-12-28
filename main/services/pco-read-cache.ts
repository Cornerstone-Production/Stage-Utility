// pco-read-cache.ts — the one read cache Planning Center's clients and the controller's
// plan reads share: TTL, failure hold, coalescing, last good value and outage lines.
//
// One implementation, an instance per owner (pcoServicesApi, the calendar client, the
// controller), so each keeps its own entries, bound and clear. Callers build the keys,
// with the App ID in each one, so an entry answers only the account that read it.

import { errorMessage } from "./errors.js";
import { OutageLog } from "./repeat-log.js";
import { scrub, scrubCause } from "./scrub.js";

/**
 * How long a failed read is held: inside it the same failure is answered again without
 * asking. One constant on purpose, for every held read: a page polling every minute, on
 * every screen, through a 429 episode keeps the episode going, and the live timer reads
 * plan times about once a second. Long enough to throttle that, short enough that a blip
 * does not blank the countdown for the fifteen minutes a success is held.
 */
export const PCO_FAILURE_HOLD_MS = 30_000;

/** How long an answer is served: fixed, or chosen per answer. Resolved on every READ, not
 *  stamped at write time, so a tier that depends on context (MEDIUM, which tightens inside
 *  a service window) applies to entries already cached when the context changed. */
export type Ttl<T> = number | ((value: T) => number);

export interface ReadOptions<T> {
  /** Serve a good answer for this long. None: every read asks. */
  ttl?: Ttl<T>;
  /** Throw a failure again for this long without asking. None: a failure is not held. A
   *  failure never replaces a good answer still being served (one that landed first). */
  holdFailureMs?: number;
  /** Which failures are Planning Center's, to hold and say: anything else (a bug) is
   *  rethrown untouched. None: every failure. */
  isOutage?: (err: unknown) => boolean;
  /** Callers asking for the key while a read runs share that read. */
  coalesce?: boolean;
  /** Keep each good answer under this key, for lastGood(): what a caller answers with
   *  when a later read fails. The most recently kept 500 are held. */
  keepLastGood?: string;
  /** Never let the kept answer go to that bound. */
  pinLastGood?: boolean;
  /** Say a failure once per outage of `key`, and once when it is back. Each line gets its
   *  parts scrubbed: `cause` the failure, `note` the outage's tail. */
  outage?: { key: string; back: (note: string) => string; down: (cause: string, note: string) => string };
}

type Entry = { at: number; ttl: Ttl<never>; value: unknown } | { at: number; ttl: number; error: unknown };

/** A last good answer, when it was read, and whether the bound may let it go. */
type Kept = { value: unknown; at: number; pinned: boolean };

const KEPT_MAX = 500;

export class PcoReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly kept = new Map<string, Kept>();
  /** The outage runs `outage` reports to. Replaceable, so a test can settle at once. */
  outages = new OutageLog();

  /** @param max entries held, the oldest written going first. */
  constructor(private readonly max = 200) {}

  async read<T>(key: string, produce: () => Promise<T>, opts: ReadOptions<T> = {}): Promise<T> {
    const entry = this.live(key);
    if (entry) {
      if ("error" in entry) throw entry.error;
      return entry.value as T;
    }
    if (!opts.coalesce) return this.ask(key, produce, opts);
    const running = this.inFlight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const read = this.ask(key, produce, opts).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, read);
    return read;
  }

  private async ask<T>(key: string, produce: () => Promise<T>, opts: ReadOptions<T>): Promise<T> {
    const { outage } = opts;
    let value: T;
    try {
      value = await produce();
    } catch (err) {
      if (opts.isOutage && !opts.isOutage(err)) throw err;
      const current = this.live(key);
      if (opts.holdFailureMs !== undefined && (!current || "error" in current)) {
        this.write(key, { at: Date.now(), ttl: opts.holdFailureMs, error: err });
      }
      if (outage) {
        const decision = this.outages.fail(outage.key, errorMessage(err), Date.now());
        // Each part is scrubbed: the cause and note here, the names by the caller's line.
        // The outer pass only escapes, with no length cut so a long cause cannot cut the
        // note off; it is the barrier the log scan reads, which cannot see the template.
        if (decision.log) console.warn(scrub(outage.down(scrubCause(errorMessage(err)), scrub(decision.note)), Infinity));
      }
      throw err;
    }
    if (opts.ttl !== undefined) this.set(key, value, opts.ttl);
    if (opts.keepLastGood !== undefined) {
      // Re-set, so the most recently kept stay when the map is bounded.
      this.kept.delete(opts.keepLastGood);
      this.kept.set(opts.keepLastGood, { value, at: Date.now(), pinned: opts.pinLastGood === true });
      if (this.kept.size > KEPT_MAX) {
        const oldest = [...this.kept].find(([, k]) => !k.pinned);
        if (oldest) this.kept.delete(oldest[0]);
      }
    }
    if (outage) {
      const back = this.outages.ok(outage.key, Date.now());
      if (back.log) console.log(scrub(outage.back(scrub(back.note)), Infinity));
    }
    return value;
  }

  /** The unexpired entry for `key`, its TTL resolved now. */
  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const ttl = typeof entry.ttl === "function" ? (entry.ttl as (value: unknown) => number)("value" in entry ? entry.value : undefined) : entry.ttl;
    if (Date.now() - entry.at > ttl) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** A cached good answer, for a reader whose caching `read` cannot say: one that caches
   *  only some answers, or skips the lookup on request. */
  get<T>(key: string): T | undefined {
    const entry = this.live(key);
    return entry && "value" in entry ? (entry.value as T) : undefined;
  }

  set<T>(key: string, value: T, ttl: Ttl<T>): void {
    this.write(key, { at: Date.now(), ttl: ttl as Ttl<never>, value });
  }

  private write(key: string, entry: Entry): void {
    // A refreshed key moves to the back of the line and costs nobody their slot:
    // Map.set on an existing key would keep its old position and, at capacity,
    // an unrelated entry would be evicted for it.
    const refresh = this.entries.delete(key);
    if (!refresh && this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
  }

  /** When the live entry for `key` was written. */
  writtenAt(key: string): number | undefined {
    return this.live(key)?.at;
  }

  /** The last good answer kept under `key`, held or not, and when it was read. */
  lastGood<T>(key: string): { value: T; at: number } | undefined {
    const kept = this.kept.get(key);
    return kept && { value: kept.value as T, at: kept.at };
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Drop the entries and last good answers whose key `match`es, or all of them. A read in
   *  flight still lands. */
  clear(match: (key: string) => boolean = () => true): void {
    for (const map of [this.entries, this.kept]) {
      for (const key of [...map.keys()]) if (match(key)) map.delete(key);
    }
  }
}
