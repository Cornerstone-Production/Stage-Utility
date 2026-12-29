// One file per service record keeps each save to a single service's data.
//
// Records are cached in memory after the first read, so `list()` is no more
// expensive than it was — the saving is entirely on the write side.
//
// A record file that is there and cannot be read (or parsed) is never replaced.
// Taken for absent, a recorder restarted mid-service found no record, began a
// fresh one, and its first save renamed over the file holding everything
// recorded before the restart. Its saves go to a `.held-<stamp>` file beside
// it instead, so the recording carries on and both copies survive.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { getUserDataPath } from "./app-paths.js";
import { isRecord } from "../types/is-record.js";
import type { UnreadableItems } from "../types/history.js";
import { keepUnreadableEntriesIn, StoreReadError, type KeepAside } from "./data-store.js";
import { errorMessage, isNotFound } from "./errors.js";
import { parseJson } from "./parse-json.js";
import { scrub } from "./scrub.js";
import { registerStore, type StoreClass } from "./store-registry.js";
import { WriteQueue, atomicWrite } from "./write-queue.js";

/** One stamp per server run, so a held save from this run never replaces one
 *  an earlier run held for the same service. */
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, "-");

/** Everything this store holds is addressed by `serviceKey`. */
export interface Keyed {
  serviceKey: string;
}

/** Filename-safe token for a key. serviceKey holds colons (`st:plan:time`), which
 *  are illegal on Windows and would let a crafted key escape the directory. */
function safeName(key: string): string {
  const s = key
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "");
  return `${s || "unknown"}.json`;
}

export class KeyedRecordStore<T extends Keyed> {
  private cache: Map<string, T> | null = null;
  private readonly writes = new WriteQueue();
  /** In-flight load, so concurrent callers share one directory scan. */
  private loading: Promise<Map<string, T>> | null = null;
  /** Bumped by invalidate(), so an in-flight load cannot install a stale cache. */
  private loadGeneration = 0;
  /** The directory could not be listed, so any record may be one not read. */
  private dirFailure: StoreReadError | null = null;
  /** The legacy single-document file could not be read, so its records are
   *  missing from list(). Writes are unaffected: they never touch it. */
  private legacyFailure: StoreReadError | null = null;
  /** Record files, by filename, that are there and could not be read or
   *  parsed. Kept until the server restarts, even once a file reads again: the
   *  record saved since was built without it. */
  private unread = new Map<string, StoreReadError>();
  /** Files a save has already been held beside, so that is said once. */
  private heldLogged = new Set<string>();
  /** Per record with a damaged item, what sets it aside and puts it back. Kept, so
   *  a record is named on the log once and not on every read. */
  private keeps = new Map<string, KeepAside<T>>();

  /**
   * @param dirName Directory under the data dir.
   * @param legacyFile Single-document file this replaces on first use.
   * @param startedAt Sort key for list(), newest first.
   * @param classification Registered under the legacy filename as a directory so snapshots refuse a file read.
   * @param hasItems The records carry an `items` list, read as asRead says.
   */
  constructor(
    private readonly dirName: string,
    private readonly legacyFile: string,
    private readonly startedAt: (r: T) => string,
    classification: StoreClass,
    private readonly hasItems = false,
  ) {
    registerStore({ filename: legacyFile, classification, kind: "directory" });
  }

  /**
   * A record from a file or an archive as its readers get it: `items` is a list of
   * objects, and an entry that is not one waits in `unreadableItems`, which every
   * copy and edit carries along. asStored puts each back in the place it held.
   */
  asRead(stored: T): T {
    if (!this.hasItems) return stored;
    const items: unknown = (stored as { items?: unknown }).items;
    const record: T & UnreadableItems = { ...stored, items: Array.isArray(items) ? items : items == null ? [] : [items] };
    delete record.unreadableItems;
    const { value, kept } = this.keepFor(stored.serviceKey).split(record);
    return kept === undefined ? record : { ...value, unreadableItems: (kept as { items: unknown }).items };
  }

  /** The record as its file and an archive hold it. */
  asStored(record: T): T {
    if (!this.hasItems) return record;
    const { unreadableItems, ...rest } = record as T & UnreadableItems;
    return unreadableItems ? (this.keepFor(record.serviceKey).join(rest as unknown as T, { items: unreadableItems }) as T) : record;
  }

  private keepFor(serviceKey: string): KeepAside<T> {
    let keep = this.keeps.get(serviceKey);
    if (!keep) {
      keep = keepUnreadableEntriesIn<T>(`the record of ${serviceKey}`, this.dirName, { items: (entry) => (isRecord(entry) ? null : "not an object") });
      this.keeps.set(serviceKey, keep);
    }
    return keep;
  }

  private dir(): string {
    return path.join(getUserDataPath(), this.dirName);
  }

  /** Serialise writes, so two concurrent upserts cannot interleave. */
  private enqueue<R>(fn: () => Promise<R>): Promise<R> {
    return this.writes.enqueue(fn);
  }

  /**
   * Fold the old single-document file into per-key files, once.
   *
   * The legacy file is renamed rather than deleted: it is the only copy of the
   * history until the split files are known good, and a rename is cheap insurance
   * against a bug here costing someone their records.
   */
  private async migrateLegacy(into: Map<string, T>): Promise<void> {
    const legacy = path.join(getUserDataPath(), this.legacyFile);
    let raw: string;
    try {
      raw = await fs.readFile(legacy, "utf8");
    } catch (err) {
      if (isNotFound(err)) return; // already migrated, or nothing was ever recorded
      this.legacyUnread(new StoreReadError(this.legacyFile, err));
      return;
    }
    // The split files are written into a directory that could not be listed,
    // over files that may be there unread. Left for a start that can list it.
    if (this.dirFailure) return;
    let parsed: unknown;
    try {
      parsed = parseJson(raw, this.legacyFile) as typeof parsed;
    } catch (err) {
      this.legacyUnread(new StoreReadError(this.legacyFile, err, "will not parse"));
      return;
    }
    // Valid JSON that is not the old file's object (`null`, a number, a list):
    // reading `services` off it made every start exit. Left in place, said once.
    if (!isRecord(parsed)) {
      this.legacyUnread(new StoreReadError(this.legacyFile, new Error(parsed === null ? "null" : Array.isArray(parsed) ? "a list" : `a ${typeof parsed}`), "is not an object"));
      return;
    }
    const records = Object.values(isRecord(parsed.services) ? (parsed.services as Record<string, T>) : {});
    await fs.mkdir(this.dir(), { recursive: true });
    let leftUnread = 0;
    for (const r of records) {
      if (!r?.serviceKey) continue;
      // Do not clobber a per-key file that already exists — it is newer.
      if (into.has(r.serviceKey)) continue;
      // Nor one that is there and could not be read, which may be newer too.
      if (this.unread.has(safeName(r.serviceKey))) {
        leftUnread++;
        continue;
      }
      const read = this.asRead(r);
      await this.writeOne(read);
      into.set(r.serviceKey, read);
    }
    // Kept under its own name while it holds a record not split out, so the
    // next start tries that one again.
    if (leftUnread > 0) return;
    await fs.rename(legacy, `${legacy}.migrated`);
    console.log(`[${this.dirName}] split ${records.length} record(s) out of ${this.legacyFile}`);
  }

  private async writeOne(record: T): Promise<void> {
    const dir = this.dir();
    await fs.mkdir(dir, { recursive: true });
    await atomicWrite(path.join(dir, safeName(record.serviceKey)), JSON.stringify(this.asStored(record), null, 2));
  }

  private async loadAll(): Promise<Map<string, T>> {
    if (this.cache) return this.cache;
    // Share the load so concurrent callers run migrateLegacy once.
    if (!this.loading) {
      // Cleared only while it is still this load: after invalidate() a newer
      // load holds the field, and clearing that let a third start beside it.
      const load: Promise<Map<string, T>> = this.loadOnce().finally(() => {
        if (this.loading === load) this.loading = null;
      });
      this.loading = load;
    }
    return this.loading;
  }

  private async loadOnce(): Promise<Map<string, T>> {
    // Captured before the awaits. invalidate() bumps it, so a load already in
    // flight when an import rewrites the directory returns its (now stale) map
    // to whoever asked but does NOT install it as the cache — which would
    // silently undo the invalidation it raced.
    const gen = this.loadGeneration;
    const map = new Map<string, T>();
    let names: string[] = [];
    try {
      names = await fs.readdir(this.dir());
    } catch (err) {
      if (!isNotFound(err) && !this.dirFailure) {
        this.dirFailure = new StoreReadError(`The ${this.dirName} folder`, err);
        console.error(
          `[${this.dirName}] ${scrub(this.dirFailure.message, 1000)}: ${scrub(errorMessage(err), 1000)}. History from it is missing, and every save to it goes to a .held file beside the one it would replace until the server restarts. Fix the permissions or the disk, then restart.`,
        );
      }
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue; // skips .tmp and .held leftovers
      let raw: string;
      try {
        raw = await fs.readFile(path.join(this.dir(), name), "utf8");
      } catch (err) {
        if (isNotFound(err)) continue; // removed since the listing
        this.markUnread(name, new StoreReadError(`${name} in ${this.dirName}`, err));
        continue;
      }
      try {
        const r = parseJson(raw, name) as T;
        if (r?.serviceKey) map.set(r.serviceKey, this.asRead(r));
      } catch (err) {
        this.markUnread(name, new StoreReadError(`${name} in ${this.dirName}`, err, "will not parse"));
      }
    }
    await this.migrateLegacy(map);
    if (gen === this.loadGeneration) this.cache = map;
    return map;
  }

  private markUnread(name: string, failure: StoreReadError): void {
    if (!this.unread.has(name)) {
      console.error(
        `[${this.dirName}] ${scrub(failure.message, 1000)}: ${scrub(errorMessage(failure.cause), 1000)}. Left as it is, missing from history, and a save for that service goes to a .held file beside it until the server restarts. Fix the file, then restart.`,
      );
    }
    this.unread.set(name, failure);
  }

  /** The legacy file could not be read or parsed: left in place, and the
   *  history is incomplete without it. Said once. */
  private legacyUnread(failure: StoreReadError): void {
    if (this.legacyFailure) return;
    this.legacyFailure = failure;
    console.error(
      `[${this.dirName}] ${scrub(failure.message, 1000)}: ${scrub(errorMessage(failure.cause), 1000)}. The services in it are missing from history, and it is left in place. Fix it, then restart.`,
    );
  }

  /** Why a save for this key may not replace its file, or null when it may. */
  private unreadFor(serviceKey: string): StoreReadError | null {
    return this.dirFailure ?? this.unread.get(safeName(serviceKey)) ?? null;
  }

  /**
   * Why this store's history is incomplete, or null when every file read: the
   * directory, the legacy file, or the first record file that could not be
   * read or parsed. list() answers from what did read; a caller whose answer
   * goes somewhere else (an export, an import deciding what is new) checks
   * this, or uses listStrict().
   */
  unreadable(): StoreReadError | null {
    return this.dirFailure ?? this.legacyFailure ?? this.unread.values().next().value ?? null;
  }

  /** list(), for a caller that must not answer from part of the history:
   *  throws the StoreReadError instead while any of it could not be read. */
  async listStrict(): Promise<T[]> {
    const out = await this.list();
    const failure = this.unreadable();
    if (failure) throw failure;
    return out;
  }

  /** Throws when this key's record could not be read, for an operator edit
   *  that would rewrite or remove it. */
  async assertReadable(serviceKey: string): Promise<void> {
    await this.loadAll();
    const failure = this.unreadFor(serviceKey);
    if (failure) throw failure;
  }

  /** All records, newest first: the cached records themselves, so they are
   *  read, never edited. A caller that edits one fetches it with get(). */
  async list(): Promise<T[]> {
    const map = await this.loadAll();
    return [...map.values()].sort((a, b) => Date.parse(this.startedAt(b)) - Date.parse(this.startedAt(a)));
  }

  /**
   * One record, as a copy the caller may edit. The cache changes only when
   * upsert's write lands: an edit made in place on the cached record and then
   * refused by the disk was served as saved, and a restart undid it.
   */
  async get(serviceKey: string): Promise<T | null> {
    const record = (await this.loadAll()).get(serviceKey);
    return record ? structuredClone(record) : null;
  }

  /**
   * Insert or replace one record — writes exactly one file.
   *
   * Beside it, never over it, when that file could not be read: see unread.
   * Not refused, because the recorders save through here and a recording must
   * carry on. The held copy is what list() and get() answer with from then on.
   */
  async upsert(record: T): Promise<void> {
    await this.enqueue(async () => {
      const map = await this.loadAll();
      const unread = this.unreadFor(record.serviceKey);
      if (unread) await this.writeHeld(record, unread);
      else await this.writeOne(record);
      map.set(record.serviceKey, record);
    });
  }

  /**
   * Replace one record that is already on disk, keeping the file as it was
   * beside it first, as `<file>.<suffix>`: for a repair that rewrites records
   * an operator never asked to change.
   *
   * The copy is the file's bytes, not the record re-serialised, and an existing
   * copy is never replaced: a second run must not turn "the original" into the
   * first run's result. A record whose file could not be read, or is not there,
   * throws and writes nothing; it is never held beside like a recording's save,
   * since nothing is lost by leaving it alone. The copy's name must not end in
   * `.json`, or the next load would read it as a record. Answers whether it
   * made the copy (false: an earlier one was kept). Written through
   * atomicWrite rather than a plain copy: a copy torn by a crash would be kept,
   * by the rule above, as "the original".
   */
  async replaceKeepingPrior(record: T, suffix: string): Promise<boolean> {
    if (`.${suffix}`.endsWith(".json")) throw new Error(`a kept copy named *.${suffix} would load as a record`);
    return this.enqueue(async () => {
      const map = await this.loadAll();
      const unread = this.unreadFor(record.serviceKey);
      if (unread) throw unread;
      const file = path.join(this.dir(), safeName(record.serviceKey));
      const copy = `${file}.${suffix}`;
      let kept = false;
      try {
        await fs.access(copy);
        kept = true;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      if (!kept) await atomicWrite(copy, await fs.readFile(file));
      await this.writeOne(record);
      map.set(record.serviceKey, record);
      return !kept;
    });
  }

  private async writeHeld(record: T, unread: StoreReadError): Promise<void> {
    const name = safeName(record.serviceKey);
    const held = `${name}.held-${RUN_STAMP}`;
    await fs.mkdir(this.dir(), { recursive: true });
    await atomicWrite(path.join(this.dir(), held), JSON.stringify(this.asStored(record), null, 2));
    if (!this.heldLogged.has(name)) {
      this.heldLogged.add(name);
      console.error(
        `[${this.dirName}] saving ${scrub(record.serviceKey)} to ${held} rather than over ${name}, because ${scrub(unread.message, 1000)}. Both are kept: fix the file, restart, and compare them.`,
      );
    }
  }

  /** Delete one record. Returns true if it existed. Throws, removing nothing,
   *  when its file could not be read, or could not be removed: the record
   *  leaves the cache only once its file is gone, or it read as deleted until
   *  a restart brought it back. */
  async delete(serviceKey: string): Promise<boolean> {
    return this.enqueue(async () => {
      const map = await this.loadAll();
      const unread = this.unreadFor(serviceKey);
      if (unread) {
        throw new StoreReadError(
          `${safeName(serviceKey)} in ${this.dirName}`,
          unread.cause,
          "was not deleted: it could not be read since this server started",
        );
      }
      if (!map.has(serviceKey)) return false;
      await fs.rm(path.join(this.dir(), safeName(serviceKey)), { force: true });
      map.delete(serviceKey);
      return true;
    });
  }

  /** Drop the in-memory copy — used after an import writes files behind our back. */
  invalidate(): void {
    this.cache = null;
    this.loading = null;
    this.loadGeneration += 1;
  }
}
