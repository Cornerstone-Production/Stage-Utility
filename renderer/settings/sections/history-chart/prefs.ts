// Which series and figures a section shows, remembered. Every one is a per-BROWSER view
// preference, never a recording setting: it must not reach another operator's screen (the SPL
// metric list was once server-wide in settingsStore.splVisibleMetrics, so one person clicking a
// legend entry changed what everybody saw; it is a localStorage entry now).

import { useCallback, useEffect, useState } from "react";
import { readStored, storeFailure, writeStored } from "../../../lib/safe-storage";
import { useLatestRef } from "../../../lib/use-latest-ref";

/** Who wants to know when a stored key list changes. localStorage fires `storage` only in OTHER
 *  tabs, so two readers of one entry in ONE tab never hear of each other's writes: two strips
 *  on a page disagreed until reopened, and the Sound card's plotted metric once relabelled the
 *  card and left the service header quoting the old metric's level. */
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

/** Read a stored key list, dropping anything no longer offered. `fallback` when nothing is stored
 *  or it is unreadable, NOT when every stored key has since been removed: that lands on the empty
 *  list, the same state as an operator who unticked everything (nothing in the store tells them
 *  apart, and falling back would spring every default back on). */
export function readStoredKeys(
  storageKey: string,
  /** The keys still on offer, or null for "anything the operator stored". null is for a list whose
   *  offering is PER RECORD (the Smaart metrics one service carries are not another's): filtering
   *  against the record on screen would quietly drop every metric it lacks, the next time the
   *  choice was written. */
  allowed: readonly string[] | null,
  fallback: string[],
): string[] {
  const stored = readStored(storageKey, parseKeyList, null);
  if (!stored) return fallback;
  // An EMPTY stored list is a real choice ("show me no figures") and is kept.
  return stored.filter((k) => allowed == null || allowed.includes(k));
}

/** Add a key to a stored selection ONCE. A new default reaches nobody with a stored selection
 *  (the stored list wins and cannot contain a key that did not exist when written: `average`
 *  landed exactly there). Once, because adding it on every load would undo the operator's untick,
 *  worse than never offering it; the marker is a separate entry, not a version on the list, so a
 *  hand-edited or cleared selection does not re-run it. Throws nothing: a browser that refuses
 *  to write just does not get the default, which is the state it was already in. */
export function addDefaultOnce(storageKey: string, key: string): void {
  const marker = `${storageKey}:added:${key}`;
  // Private mode, a full quota, a hostile profile: any failing step ends the run; the operator
  // keeps the selection they had and nothing is silently rewritten.
  if (readStored(marker, (raw) => Boolean(raw), true)) return;
  if (!writeStored(marker, "1")) return;
  const keys = readStored(storageKey, parseKeyList, null);
  // Nothing stored = the DEFAULTS apply and already carry the key; writing a list
  // here would freeze today's defaults.
  if (!keys || keys.includes(key)) return;
  writeStored(storageKey, JSON.stringify([...keys, key]));
}

/** A ticked-key set backed by localStorage. Returns the write failure rather than swallowing it
 *  (private mode throws on setItem): a popover that silently forgets every choice is worse than
 *  one that says it could not remember. */
export function useStoredKeys(
  storageKey: string,
  allowed: readonly string[] | null,
  fallback: string[],
): [string[], (key: string) => Error | null, (keys: string[]) => Error | null] {
  const [keys, setKeys] = useState<string[]>(() => readStoredKeys(storageKey, allowed, fallback));
  /** Replace the whole selection at once. Not a loop of `toggle`: every call in one tick closes
   *  over the SAME `keys`, so the last write wins and the rest are lost (a "Show all" over three
   *  hidden series brought one back). */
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

  /** Both are fresh arrays every render, so neither can be a dependency without rebuilding the
   *  subscription every time. Mirrored after render, never assigned during it. */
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
