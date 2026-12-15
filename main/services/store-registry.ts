// store-registry.ts — every persisted store, and whether a backup should carry it.
//
// The rule this enforces: a store is either the operator's WORK, which must
// survive a rebuild, or an OBSERVATION of what happened, which must not be
// restored onto another machine. Getting that wrong is silent both ways — a
// forgotten config store is simply missing after a restore, and a history store
// wrongly included fabricates services a box never ran.
//
// It used to be two hand-maintained arrays in config-snapshot.ts, guarded by a
// test that scanned the source for `new DataStore<…>(`. That guard had holes it
// could not see past:
//
//   - the regex could not cross a `>`, so a store with a NESTED generic was
//     invisible. signal-store.ts declares `new DataStore<Record<string,
//     SignalState>>("signals.json", …)` and was missed — the scan found 22 of 23
//     stores, and CI was green only because someone had independently remembered
//     to classify that one.
//   - the directory read was not recursive, so anything under archive/, routes/
//     or update/ would never be seen at all.
//   - a store written without a type argument would not match either.
//
// Classification is now a constructor argument. A store cannot be created
// without stating which it is, the type checker enforces it, and the list is
// derived from what actually exists rather than from what someone remembered to
// add. See stores.ts for why registration is not lazy.

import type { RestoreCheck } from "./restore-check.js";

/** Which half of a backup a store belongs to. */
export type StoreClass =
  /** The operator's work: settings, views, layouts, patch sheets. Restored. */
  | "config"
  /** Recorded history and logs: observations of what happened. Not restored. */
  | "runtime";

/** The file a store used before it was renamed, and the log tag its migration speaks under. */
export interface RenamedFrom {
  filename: string;
  logTag: string;
}

export interface RegisteredStore {
  /** Filename for a DataStore; the legacy single-document name for a keyed one. */
  filename: string;
  classification: StoreClass;
  /**
   * The name this store's file had before a release renamed it. An install that
   * upgrades has the old file on disk: store-file-adoption.ts moves it into
   * place, and config-snapshot maps it when an OLD backup is restored. Declared
   * once, here, so those two cannot disagree about which names moved.
   */
  renamedFrom?: RenamedFrom;
  /**
   * Whether the store is one file or a DIRECTORY of per-service files.
   *
   * A keyed store registers its LEGACY single-document filename, so reading it
   * with readFile succeeds — it just returns the stale pre-split document and
   * omits every per-service file written since. Backing one up would look like
   * it worked. configSnapshot.build refuses a config store of this kind rather
   * than producing a backup that is quietly missing most of its content.
   */
  kind: "file" | "directory";
  /**
   * What a restore of this file must pass: the rules the store's own save path
   * applies. Every "config" DataStore declares one (its constructor will not
   * type-check without it); config-snapshot refuses a restore that fails any.
   */
  restoreCheck?: RestoreCheck;
  /** The top-level JSON kinds a DataStore reads ("list", "object", "other");
   *  a file of any other kind is moved aside on load (see DataStore.load). */
  jsonKinds?: readonly string[];
}

const registry = new Map<string, RegisteredStore>();

/** Called by DataStore / KeyedRecordStore on construction. */
export function registerStore(entry: RegisteredStore): void {
  const existing = registry.get(entry.filename);
  if (existing && existing.classification !== entry.classification) {
    // Two stores over one filename disagreeing about whether it is backed up is
    // never intentional, and whichever loaded second would silently win.
    throw new Error(
      `[store-registry] ${entry.filename} registered as both ${existing.classification} and ${entry.classification}`,
    );
  }
  registry.set(entry.filename, entry);
}

export function allStores(): RegisteredStore[] {
  return [...registry.values()];
}

export function storesOfClass(classification: StoreClass): RegisteredStore[] {
  return allStores().filter((s) => s.classification === classification);
}

/** Filenames a config snapshot carries. Derived, never hand-maintained. */
export function configFilenames(): string[] {
  return storesOfClass("config").map((s) => s.filename);
}

/** Every store that was renamed, with the name it replaced. */
export function renamedStores(): (RegisteredStore & { renamedFrom: RenamedFrom })[] {
  return allStores().filter((s): s is RegisteredStore & { renamedFrom: RenamedFrom } => s.renamedFrom !== undefined);
}

/** The restore check a store declared for `filename`, or undefined. */
export function restoreCheckFor(filename: string): RestoreCheck | undefined {
  return registry.get(filename)?.restoreCheck;
}
