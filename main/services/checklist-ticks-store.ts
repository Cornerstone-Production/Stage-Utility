// Checklist ticks are runtime data so restoring a backup cannot tick a current plan.
// Each plan has its own bucket, so switching plans needs no clearing job.
// Switching back still shows what was done.

import { Refused } from "./refused.js";
import { DataStore } from "./data-store.js";
import { isWireKey } from "./field-rules.js";
import { scrub, scrubError } from "./scrub.js";
import { WriteQueue } from "./write-queue.js";

/** planId -> the item keys ticked on that plan. */
type TicksFile = Record<string, string[]>;

/** Keep only the most recent plans for weekly lookback. */
const KEEP_PLANS = 4;

/** A tick's key is a checklist row's category and folded wording (plan-note-checklist.ts):
 *  one line, and a whole note line can run long. Bounded, with the count of ticked rows
 *  a plan keeps, so a LAN client looping unique keys cannot grow the file without end. */
export const MAX_TICK_KEY = 1000;
export const MAX_TICKS_PER_PLAN = 1000;

/** Refuse invalid plan ids because cleaning one could tick the wrong plan. */
function assertSafePlanId(planId: string): void {
  if (!isWireKey(planId)) {
    throw new Error(`checklist ticks: refusing an unsafe plan id "${scrub(planId, 32)}"`);
  }
}

const store = new DataStore<TicksFile>("checklist-ticks.json", {}, "runtime");

/** Map keys come from requests, and insertion order lets pruning find the oldest plan. */
let cache = new Map<string, Set<string>>();
let loaded = false;

/** Share the load so concurrent cold callers cannot each replace the cache. */
let loading: Promise<void> | null = null;

/** Copying cache and publishing after the save is a read-modify-write. */
const writes = new WriteQueue();

function toFile(map: ReadonlyMap<string, Set<string>>): TicksFile {
  return Object.fromEntries([...map].map(([plan, keys]) => [plan, [...keys]])) as TicksFile;
}

/** A deep-enough copy to mutate without touching what `get`/`all` are reading. */
function copyOf(map: ReadonlyMap<string, Set<string>>): Map<string, Set<string>> {
  return new Map([...map].map(([plan, keys]) => [plan, new Set(keys)]));
}

/** Drop the oldest plans until only KEEP_PLANS remain. */
function prune(map: Map<string, Set<string>>): void {
  while (map.size > KEEP_PLANS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  loading ??= (async () => {
    // A plan whose ticks are not a list (a hand edit) is read as none ticked and
    // left out by the next save: these are observations, not the operator's work.
    // Making a Set of an object made every boot exit.
    const plans = Object.entries(await store.load());
    const read = plans.filter(([, keys]) => Array.isArray(keys));
    if (read.length < plans.length) {
      console.warn(`[checklist] checklist-ticks.json: ${scrub(plans.length - read.length)} plan(s) whose ticks are not a list, read as none ticked; the next save leaves them out`);
    }
    cache = new Map(read.map(([plan, keys]) => [plan, new Set(keys)]));
    loaded = true;
  })();
  try {
    await loading;
  } finally {
    // Cleared whichever way it went: a load that failed must not be remembered
    // as still in flight, or every later caller would await a dead promise.
    loading = null;
  }
}

async function saveOrReport(
  next: Map<string, Set<string>>,
  action: string,
  planId: string,
  key?: string,
): Promise<void> {
  try {
    await store.save(toFile(next));
  } catch (err) {
    const what = key === undefined
      ? `${action} plan ${planId}`
      : `${action} "${key}" on plan ${planId}`;
    // Keep wire values out of the log format string. scrubError keeps the stack in one record.
    console.error("[checklist] could not save, NOT recorded:", scrub(what, 200), scrubError(err));
    throw err;
  }
}

export const checklistTicksStore = {
  async init(): Promise<void> {
    await ensureLoaded();
  },

  /** The keys ticked on this plan. Empty for a plan nobody has touched. */
  get(planId: string): string[] {
    return [...(cache.get(planId) ?? [])];
  },

  /** Everything, for the state broadcast. */
  all(): TicksFile {
    return toFile(cache);
  },

  async set(planId: string, key: string, done: boolean): Promise<void> {
    assertSafePlanId(planId);
    if (done && (key.length > MAX_TICK_KEY || /[\r\n]/.test(key))) throw new Refused(`a checklist row's key is one line of at most ${MAX_TICK_KEY} characters`);
    return writes.enqueue(async () => {
      await ensureLoaded();
      if (done && cache.get(planId)?.has(key) !== true && (cache.get(planId)?.size ?? 0) >= MAX_TICKS_PER_PLAN) {
        throw new Refused(`a plan keeps at most ${MAX_TICKS_PER_PLAN} ticked rows`);
      }

      const next = copyOf(cache);
      // Re-insert the active plan so pruning treats it as newest.
      const keys = next.get(planId) ?? new Set<string>();
      next.delete(planId);
      next.set(planId, keys);

      if (done) keys.add(key);
      else keys.delete(key);

      prune(next);
      await saveOrReport(next, done ? "tick" : "untick", planId, key);
      cache = next;
    });
  },

  /** Clear one plan's ticks — the manual "start this week over". */
  async clear(planId: string): Promise<void> {
    assertSafePlanId(planId);
    return writes.enqueue(async () => {
      await ensureLoaded();
      if (!cache.has(planId)) return;
      const next = copyOf(cache);
      next.delete(planId);
      await saveOrReport(next, "clear", planId);
      cache = next;
    });
  },
};
