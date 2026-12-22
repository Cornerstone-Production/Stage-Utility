// Which series and figures a section shows, remembered. Every one is a
// per-BROWSER view preference, never a recording setting: it must not reach
// another operator's screen.

import { useCallback, useEffect, useState } from "react";
import { readStored, storeFailure, writeStored } from "../../../lib/safe-storage";
import { useLatestRef } from "../../../lib/use-latest-ref";

/** Who wants to know when a stored key list changes. localStorage fires `storage`
 *  only in OTHER tabs, so two readers of one entry in one tab need this map. */
const listeners = new Map<string, Set<() => void>>();

/** Tell everyone reading `storageKey` that it changed. */
export function notifyStoredKeys(storageKey: string): void {
  for (const fn of listeners.get(storageKey) ?? []) fn();
}

/** Listen for writes to `storageKey` from anywhere in this tab. */
export function subscribeStoredKeys(storageKey: string, fn: () => void): () => void {
  let set = listeners.get(storageKey);
  if (!set) listeners.set(storageKey, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) listeners.delete(storageKey);
  };
}

/** Store a key list and tell this tab's other readers. Returns the failure.
 *  Announces only a write that LANDED: a reader woken by a refused write re-reads
 *  the old list and `useStoredKeys` would drop the choice it holds for the session. */
export function writeStoredKeys(storageKey: string, keys: readonly string[]): Error | null {
  const failure = storeFailure(storageKey, JSON.stringify(keys));
  if (!failure) notifyStoredKeys(storageKey);
  return failure;
}

/** The strings in a stored JSON list, or null when absent or not a list. Throws on
 *  non-JSON; `readStored` turns that into its fallback. */
function parseKeyList(raw: string | null): string[] | null {
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return null;
  return parsed.filter((k): k is string => typeof k === "string");
}

/** Read a stored key list, dropping anything no longer offered. `fallback` when
 *  nothing is stored or it is unreadable, NOT when every stored key has since been
 *  removed: that is the empty list, the same state as an operator who unticked all. */
export function readStoredKeys(
  storageKey: string,
  /** The keys still on offer, or null for "anything stored". null is for a list
   *  whose offering is PER RECORD (Smaart metrics): filtering against the record
   *  on screen would drop the metrics it lacks on the next write. */
  allowed: readonly string[] | null,
  fallback: string[],
): string[] {
  const stored = readStored(storageKey, parseKeyList, null);
  if (!stored) return fallback;
  // An EMPTY stored list is a real choice ("show me no figures") and is kept.
  return stored.filter((k) => allowed == null || allowed.includes(k));
}

/** Add a key to a stored selection ONCE. A new default reaches nobody with a stored
 *  selection (it cannot contain a key that did not exist when written). Once, so an
 *  untick is never undone on the next load; the marker is a separate entry, not a
 *  version on the list, so a hand-edited or cleared selection does not re-run it.
 *  Throws nothing: a browser that refuses to write just does not get the default. */
export function addDefaultOnce(storageKey: string, key: string): void {
  const marker = `${storageKey}:added:${key}`;
  // Private mode, a full quota: any failing step ends the run with the selection untouched.
  if (readStored(marker, (raw) => Boolean(raw), true)) return;
  if (!writeStored(marker, "1")) return;
  const keys = readStored(storageKey, parseKeyList, null);
  // Nothing stored = the DEFAULTS apply and already carry the key; writing a list
  // here would freeze today's defaults.
  if (!keys || keys.includes(key)) return;
  writeStored(storageKey, JSON.stringify([...keys, key]));
}

/** A ticked-key set backed by localStorage. Returns the write failure (private mode
 *  throws on setItem) so the popover can say it could not remember. */
export function useStoredKeys(
  storageKey: string,
  allowed: readonly string[] | null,
  fallback: string[],
): [string[], (key: string) => Error | null, (keys: string[]) => Error | null] {
  const [keys, setKeys] = useState<string[]>(() => readStoredKeys(storageKey, allowed, fallback));
  /** Replace the whole selection at once. Not a loop of `toggle`: every call in one
   *  tick closes over the SAME `keys`, so the last write wins. */
  const replace = useCallback(
    (next: string[]): Error | null => {
      setKeys(next);
      return writeStoredKeys(storageKey, next);
    },
    [storageKey],
  );
  const toggle = useCallback(
    (key: string): Error | null =>
      replace(keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]),
    [keys, replace],
  );

  /** Both are fresh arrays every render, so neither can be a dependency of the subscription. */
  const latest = useLatestRef({ allowed, fallback });
  // Another component wrote this entry: re-read, so two strips cannot disagree.
  // For the writer itself this lands on an equal list.
  useEffect(
    () =>
      subscribeStoredKeys(storageKey, () => {
        setKeys(readStoredKeys(storageKey, latest.current.allowed, latest.current.fallback));
      }),
    [storageKey, latest],
  );
  return [keys, toggle, replace];
}
