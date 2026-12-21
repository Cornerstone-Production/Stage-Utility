// Companion reads signals as variables and decides what action to take.
// A failed evaluation leaves the value in place.
// Persisted so routing survives a restart.

import type { SignalState } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { DataStore } from "./data-store.js";

const store = new DataStore<Record<string, SignalState>>("signals.json", {}, "runtime");

/** The action that sets a signal. */
export const SIGNAL_ACTION_ID = "companion.signal-from-roster";

/** The signal a rule's action sets, or null for an action that sets none. */
export function signalSetBy(action: { id: string; params?: Record<string, unknown> }): string | null {
  if (action.id !== SIGNAL_ACTION_ID) return null;
  return String(action.params?.signal ?? "").trim() || null;
}

/** Kept in memory so reads are synchronous for the SSE hello burst. */
let cache: Record<string, SignalState> | null = null;

async function load(): Promise<Record<string, SignalState>> {
  if (!cache) cache = await store.load();
  return cache;
}

function publish(all: Record<string, SignalState>): void {
  cache = all;
  broadcast("companion:signals", all);
}

export const signalStore = {
  /** Load once at startup so `all()` is populated before the first client connects. */
  async init(): Promise<void> {
    await load();
  },

  /** Every signal, for the SSE hello burst. Empty until init() has run. */
  all(): Record<string, SignalState> {
    return cache ?? {};
  },

  /** A successful evaluation: set the value and clear any previous error. */
  async set(name: string, value: string, meta: { ruleId?: string | null } = {}): Promise<void> {
    const key = name.trim();
    if (!key) return;
    const next = await store.update((cur) => ({
      ...cur,
      [key]: { value, at: new Date().toISOString(), ruleId: meta.ruleId ?? null, error: null },
    }));
    publish(next);
  },

  /**
   * A failed evaluation: record why, and LEAVE THE VALUE ALONE.
   *
   * A signal that has never resolved gets an empty value so the module can show the
   * error without inventing a route.
   */
  async fail(name: string, reason: string, meta: { ruleId?: string | null } = {}): Promise<void> {
    const key = name.trim();
    if (!key) return;
    const next = await store.update((cur) => {
      const prev = cur[key];
      return {
        ...cur,
        [key]: {
          value: prev?.value ?? "",
          at: prev?.at ?? new Date().toISOString(),
          ruleId: meta.ruleId ?? prev?.ruleId ?? null,
          error: reason,
        },
      };
    });
    publish(next);
  },

  /** Take a signal out, so Companion stops reading a value nothing sets any more. Whether it was there. */
  async remove(name: string): Promise<boolean> {
    const key = name.trim();
    let removed = false;
    const next = await store.update((cur) => {
      if (!Object.hasOwn(cur, key)) return cur;
      removed = true;
      const { [key]: _gone, ...rest } = cur;
      return rest;
    });
    if (removed) publish(next);
    return removed;
  },
};
