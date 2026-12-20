// Companion reads signals as variables and decides what action to take.
// A failed evaluation leaves the value in place.
// Persisted so routing survives a restart.

import type { SignalState } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { DataStore } from "./data-store.js";

const store = new DataStore<Record<string, SignalState>>("signals.json", {}, "runtime");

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
};
