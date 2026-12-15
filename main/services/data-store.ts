// Generic JSON persistence over userData. Every store is an instance of this class.

import * as fs from "fs/promises";
import * as path from "path";

import { getUserDataPath } from "./app-paths.js";
import { errnoCode, errorMessage, isNotFound } from "./errors.js";
import { adoptLegacyStoreFile } from "./store-file-adoption.js";
import type { RestoreCheck } from "./restore-check.js";
import { registerStore, type RenamedFrom, type StoreClass } from "./store-registry.js";
import { WriteQueue, atomicWrite } from "./write-queue.js";
import { JsonParseError, parseJson } from "./parse-json.js";
import { scrub, scrubError } from "./scrub.js";

/**
 * A store file that is there but could not be read: EACCES, EIO, EMFILE, a
 * directory where the file should be. Not the absence of data. Held by the store
 * (see unreadable()), and thrown by a save refused because of it.
 */
export class StoreReadError extends Error {
  readonly code: string;
  /** What a route that throws it answers: the server cannot serve this now,
   *  which is not a bug in it (500). */
  readonly status = 503;

  constructor(
    readonly filename: string,
    cause: unknown,
    action = "could not be read",
  ) {
    const code = errnoCode(cause) ?? "error";
    super(`${filename} ${action} (${code})`, { cause });
    this.name = "StoreReadError";
    this.code = code;
  }
}

interface StoreOptions<T> {
  renamedFrom?: RenamedFrom;
  normalize?: (parsed: T) => T;
  /** The top-level JSON kinds the file may hold. Default: the default value's. */
  kinds?: readonly JsonKind[];
  /**
   * What in the file no reader can use, held aside and written back with every
   * save, so a rewrite of the rest never drops it. `split` takes it out of what a
   * load parses, before `normalize`, and answers `kept: undefined` when there is
   * none; `join` puts it back into what a save writes. Saying so is `split`'s.
   */
  keep?: KeepAside<T>;
}

export interface KeepAside<T> {
  split: (parsed: T) => { value: T; kept: unknown };
  join: (value: T, kept: unknown) => unknown;
}

type JsonKind = "list" | "object" | "other";

/**
 * A config store's options. `restoreCheck` is required: a restore writes this
 * store's file whole, and without the rules its settings routes apply on a save,
 * any device on the LAN could post a backup that puts there what those routes
 * refuse. See restore-check.ts.
 */
interface ConfigStoreOptions<T> extends StoreOptions<T> {
  restoreCheck: RestoreCheck;
}

/** Told after any store's write lands. See onAnyStoreSaved(). */
const anySavedListeners: (() => void)[] = [];

/**
 * Call `listener` after any store's write lands: the disk takes writes again.
 * For a holder of a change whose own save failed (saved-list.ts), which has
 * nothing else to tell it when the disk has room. Runs synchronously after the
 * write, like onSaved(), so it may queue I/O but must not do any before returning.
 */
export function onAnyStoreSaved(listener: () => void): void {
  anySavedListeners.push(listener);
}

/** The top-level kind of a JSON value, as a store's shape check sees it. */
const KIND_WORDS: Record<JsonKind, string> = { list: "a list", object: "an object", other: "a value" };

function jsonKind(v: unknown): JsonKind {
  if (Array.isArray(v)) return "list";
  return typeof v === "object" && v !== null ? "object" : "other";
}

export class DataStore<T> {
  // What every reader is served. It only ever holds what has landed on disk:
  // set after a write, never before, so no reader sees an edit that may still
  // fail, and nothing can install an older value over it once it is there.
  private cache: T | null = null;
  // Bumped by every write that lands and by reload(). A read that started under
  // an earlier generation holds bytes something newer has replaced, so it does
  // not install them.
  private generation = 0;
  // Writes begun, and writes begun but not yet finished. The corrupt-file
  // quarantine reads these: see load().
  private writesBegun = 0;
  private writing = 0;
  // The last read's failure, until a read succeeds. While it is set, load()
  // serves the defaults without caching them.
  private readFailure: StoreReadError | null = null;
  // The first read failure this process saw, kept until it exits: writes are
  // refused while it is set. Not cleared when the file reads again, because
  // what the process built from the defaults outlives that read — the screens
  // held in memory since boot, saved whole on the next edit, replaced the real
  // views.json the moment a permission fix let a save through. secrets.bin
  // makes the same call: fix the file, then restart.
  private servedDefaults: StoreReadError | null = null;
  // Set when a load found the file unparseable, whether or not the quarantine
  // rename then worked; kept for the life of the process. See loadedFromCorrupt.
  private corruptLoad = false;
  // Set while the file holds valid JSON of a kind this store does not keep
  // (see load()); readFailure holds the failure then.
  private wrongKind = false;
  private filePath: string | null = null;
  // What options.keep took out of the last file read, written back on each save.
  private kept: unknown = undefined;
  // Serializes writes so concurrent saves/updates can't interleave (the file
  // write isn't atomic) or clobber each other's read-modify-write. Critical
  // because `settings.json` is patched both by user actions and by background
  // tasks (the live poller advancing the plan), which would otherwise race.
  //
  // Shared with secrets.ts rather than duplicated: this store had the guard and
  // that one did not, which is how two concurrent saves there could splice a
  // secrets blob that no longer decrypted.
  private writes = new WriteQueue();
  // Told after every write that landed. See onSaved().
  private savedListeners: ((previous: T | null, next: T) => void)[] = [];

  /**
   * @param classification Whether a config snapshot carries this store. Required
   *   on purpose: it used to be a separate hand-maintained list, and a store
   *   omitted from it was silently missing from every backup until an operator
   *   restored one and found their work gone. Now it cannot be forgotten.
   * @param options.renamedFrom The file this store read before a release renamed
   *   it. Before the first read or write, an old file with no new one beside it is
   *   moved into place (store-file-adoption.ts), so an upgrade does not start the
   *   store empty. Also what config-snapshot maps when an old backup is restored.
   * @param options.normalize Applied to what a load parses from disk, so a shape an
   *   older build wrote is read as today's. The file keeps the old shape until the
   *   next save, which writes the new one. It must be total: it runs on whatever
   *   the file held.
   * @param options.restoreCheck Required for a "config" store: the rules a restore
   *   of this file must pass, the same ones its settings routes apply on a save.
   */
  constructor(filename: string, defaultValue: T, classification: "config", options: ConfigStoreOptions<T>);
  constructor(filename: string, defaultValue: T, classification: "runtime", options?: StoreOptions<T>);
  constructor(
    private readonly filename: string,
    private readonly defaultValue: T,
    classification: StoreClass,
    private readonly options: StoreOptions<T> & { restoreCheck?: RestoreCheck } = {},
  ) {
    registerStore({
      filename,
      classification,
      kind: "file",
      renamedFrom: options.renamedFrom,
      restoreCheck: options.restoreCheck,
    });
  }

  /**
   * Call `listener` after every write that landed, with what the store held
   * before it (null when nothing had read it yet) and what it holds now.
   *
   * For a reader that must notice a change however it was made: views.json is
   * saved from sixteen places, and a check at each would be the one that is
   * missing. The listener runs synchronously after the file is written and must
   * not do I/O of its own; see writeRaw for what a throw does.
   */
  onSaved(listener: (previous: T | null, next: T) => void): void {
    this.savedListeners.push(listener);
  }

  /** Run `fn` after all prior queued writes settle (success or failure). */
  private enqueue<R>(fn: () => Promise<R>): Promise<R> {
    return this.writes.enqueue(fn);
  }

  private async writeRaw(data: T): Promise<void> {
    // Refused before anything changes: see servedDefaults.
    if (this.servedDefaults) {
      throw new StoreReadError(
        this.filename,
        this.servedDefaults.cause,
        "was not saved: it could not be read since this server started, and saving would replace it",
      );
    }
    // A failure throws with the cache untouched: readers go on seeing what is on
    // disk, and the caller sees the error.
    const previous = this.cache;
    this.writesBegun++;
    this.writing++;
    try {
      const onDisk = this.options.keep && this.kept !== undefined ? this.options.keep.join(data, this.kept) : data;
      await atomicWrite(await this.getFilePath(), JSON.stringify(onDisk, null, 2));
    } finally {
      this.writing--;
    }
    this.cache = data;
    this.generation++;
    const listeners = [...this.savedListeners.map((l) => () => l(previous, data)), ...anySavedListeners];
    for (const listener of listeners) {
      // The write LANDED. A listener that throws must not turn it into a failed
      // save: the operator would retry, or read their work as lost, with the file
      // already correct. So it is said, once, here, on the store's own tag.
      try {
        listener();
      } catch (err) {
        console.error("[data-store] a listener to a store's saves threw; the save itself landed:", this.filename, scrub(errorMessage(err), 1000));
      }
    }
  }

  private async getFilePath(): Promise<string> {
    if (!this.filePath) {
      const userDataPath = getUserDataPath();
      await fs.mkdir(userDataPath, { recursive: true });
      if (this.options.renamedFrom) {
        await adoptLegacyStoreFile(userDataPath, this.filename, this.options.renamedFrom);
      }
      this.filePath = path.join(userDataPath, this.filename);
    }
    return this.filePath;
  }

  /**
   * The last committed value, as a copy the caller may edit freely. Changing the
   * store goes through update(): a value read here and handed to save() loses any
   * save that lands in between.
   */
  async load(): Promise<T> {
    return structuredClone(await this.read());
  }

  /** The committed value itself, read from disk the first time. Never handed out. */
  private async read(): Promise<T> {
    if (this.cache !== null) return this.cache;
    const generation = this.generation;
    const filePath = await this.getFilePath();
    let raw: string | null = null;
    let readError: unknown = null;
    try {
      raw = await fs.readFile(filePath, "utf-8");
    } catch (err) {
      // Only a missing file is the first run, safe to start from defaults.
      // Anything else is a file we could not read. Caching the defaults for it
      // is how a server came to tell every kiosk bound to it that it had never
      // heard of them, and how the next save replaced the file.
      if (!isNotFound(err)) readError = err;
    }
    // A write that landed while this read was in flight, or a reload(), makes
    // these bytes stale: installing them would put an older value over the
    // newer one, and the next save, built on it, would erase the newer from
    // disk. Serve what is there now, or read again if reload() emptied it.
    if (this.generation !== generation) return this.cache ?? this.read();
    if (this.cache !== null) return this.cache;
    if (readError !== null) {
      // Served, not cached, and saves refused: the secrets.bin model. The
      // stores are read at top-level awaits, so a throw here would keep the
      // server from starting. A reader that must not act on an empty store
      // checks unreadable().
      this.readFailed(readError);
      return this.defaultValue;
    }
    // A file of the wrong kind is judged once it is parsed, below.
    if (this.readFailure && !this.wrongKind) {
      console.log(`[data-store] ${this.filename} is readable again; restart the server to save to it`);
      this.readFailure = null;
    }
    if (raw === null) {
      this.cache = this.defaultValue;
      return this.cache;
    }
    let parsed: T;
    try {
      parsed = parseJson(raw, this.filename) as T;
    } catch (err) {
      // The file EXISTS but won't parse — corruption (e.g. a truncated write from a
      // crash). Do NOT silently fall back to defaults and then overwrite it, which
      // would destroy the data permanently. Preserve the bytes for recovery and log
      // loudly before continuing from defaults. (Atomic writes above make this rare.)
      //
      // Defaults are installed BEFORE the rename's await, so a save that lands
      // during the rename replaces them, rather than being overwritten after it.
      this.corruptLoad = true;
      this.cache = this.defaultValue;
      // A write already under way counts as one begun since: its file may land
      // during the rename too.
      const writesBefore = this.writesBegun - this.writing;
      let movedAside = true;
      try {
        await fs.rename(filePath, `${filePath}.corrupt-${Date.now()}`);
      } catch {
        movedAside = false; // best-effort backup; the log below says it failed
      }
      // Where it broke, never the parse message: that quotes the file, and
      // settings.json can hold credentials (see parse-json.ts).
      const at = err instanceof JsonParseError && err.line !== null ? `, at line ${err.line}, column ${err.column}` : "";
      console.error(
        movedAside
          ? `[data-store] ${this.filename} could not be parsed (corrupt${at}). Backed up to ${this.filename}.corrupt-* and starting fresh — recover history from that copy.`
          : `[data-store] ${this.filename} could not be parsed (corrupt${at}) and could not be moved aside; starting fresh — copy ${this.filename} somewhere safe before the next save replaces it.`,
      );
      // A save that landed before the rename ran had its file moved aside, not
      // the corrupt one: rewrite what is served once that write is done. Counted
      // by writes, because a save is served only after its flush, which can come
      // after the rename. No self-wait: a read inside the queue sees no write.
      if (this.writesBegun !== writesBefore) {
        await this.enqueue(async () => {
          const rescued = this.cache;
          if (rescued !== null && rescued !== this.defaultValue) await this.writeRaw(rescued);
        }).catch((rescueErr: unknown) => {
          console.error(
            "[data-store] could not rewrite the save that landed during the corrupt-file quarantine; it is still correct in memory but missing on disk until the next save:",
            this.filename,
            scrubError(rescueErr),
          );
        });
      }
      // reload() empties the cache, and can do it while this waited on the
      // rename. What this load found is still the defaults, not nothing.
      return this.cache ?? this.defaultValue;
    }
    // Outside the try on purpose: a normalizer that threw would otherwise be
    // read as a corrupt file and the operator's data quarantined for a bug of ours.
    // Valid JSON of a kind no reader expects (`null`, a number, a list where the
    // store keeps an object, or the reverse): a `null` settings.json made every
    // boot exit, and a normalizer is only ever handed the kind it was written
    // for. Read as an unreadable file is: the defaults served, not cached, and
    // saves refused until a restart, so nothing built on the defaults replaces
    // the operator's file.
    const kinds = this.options.kinds ?? [jsonKind(this.defaultValue)];
    const got = jsonKind(parsed);
    if (!kinds.includes("other") && !kinds.includes(got)) {
      const held = got === "other" ? (parsed === null ? "null" : `a ${typeof parsed}`) : KIND_WORDS[got];
      const failure = new StoreReadError(this.filename, new Error(held), `holds ${held}, not ${kinds.map((k) => KIND_WORDS[k]).join(" or ")}`);
      if (!this.wrongKind) {
        this.wrongKind = true;
        console.error(
          `[data-store] ${scrub(failure.message, 1000)}. Running on its defaults without saving them, and refusing saves to it until the server restarts. Fix or remove the file, then restart.`,
        );
      }
      this.readFailure = failure;
      this.servedDefaults ??= failure;
      return this.defaultValue;
    }
    if (this.wrongKind) {
      console.log(`[data-store] ${this.filename} is readable again; restart the server to save to it`);
      this.wrongKind = false;
      this.readFailure = null;
    }
    // Outside the try on purpose: a normalizer that threw would otherwise be
    // read as a corrupt file and the operator's data quarantined for a bug of ours.
    if (this.options.keep) {
      const { value, kept } = this.options.keep.split(parsed);
      parsed = value;
      this.kept = kept;
    }
    this.cache = this.options.normalize ? this.options.normalize(parsed) : parsed;
    return this.cache;
  }

  /** Record a failed read, saying so once per run of failures rather than on
   *  every retry: the kiosk responder reads on each probe. */
  private readFailed(err: unknown): void {
    const failure = new StoreReadError(this.filename, err);
    if (!this.readFailure) {
      console.error(
        `[data-store] ${scrub(failure.message, 1000)}: ${scrub(errorMessage(err), 1000)}. ` +
          "Running on its defaults without saving them, and refusing saves to it until the server restarts. Fix the permissions or the disk, then restart.",
      );
    }
    this.readFailure = failure;
    this.servedDefaults ??= failure;
  }

  /**
   * Why the last read failed, or null when it did not. While set, what load()
   * returned is the defaults, not the file: a reader whose answer to an empty
   * store goes out to something else (a kiosk told it is unknown, a backup)
   * checks this first.
   */
  unreadable(): StoreReadError | null {
    return this.readFailure;
  }

  /**
   * Whether this process found the file unparseable and is serving defaults in
   * its place. Set before the best-effort rename aside, so it holds when that
   * rename failed and no `.corrupt-*` copy exists to say so. For a reader whose
   * answer to an empty store would delete something (the stage-plot tidy).
   */
  get loadedFromCorrupt(): boolean {
    return this.corruptLoad;
  }

  /**
   * Why every save to this store is refused, or null when none is: set by the
   * first failed read and kept until the server restarts, even once the file
   * reads again. A pass that is about to write checks this, not unreadable(),
   * or a read that failed earlier and succeeds now lets it start a write that
   * is then refused half-way.
   */
  refusingSaves(): StoreReadError | null {
    return this.servedDefaults;
  }

  /** The committed value as a copy, now, or null if nothing has read the store
   *  yet: for a mutator of another store, which cannot await, that must check
   *  against this one at the moment it writes. */
  peek(): T | null {
    return this.cache === null ? null : structuredClone(this.cache);
  }

  /** load(), for a reader that must not answer from the defaults: throws the
   *  StoreReadError instead while the file cannot be read. */
  async loadStrict(): Promise<T> {
    const value = await this.load();
    if (this.readFailure) throw this.readFailure;
    return value;
  }

  /** Replace the whole value, for a writer that did not read it first. One that
   *  did uses update(). */
  async save(data: T): Promise<void> {
    // A copy, taken now: the caller's object stays theirs to change.
    const copy = structuredClone(data);
    await this.enqueue(() => this.writeRaw(copy));
  }

  /**
   * Atomic read-modify-write, serialized against other save/update calls on this
   * store. Use this instead of load()+save() to avoid a lost-update race when two
   * writers patch the same file concurrently.
   *
   * `mutate` gets a copy of what the store holds, so it may edit in place or
   * return a new value; either is written. Handing back what it was given with
   * nothing changed writes nothing: the kiosk probe every two seconds relies on
   * that to stay off the SD card.
   */
  async update(mutate: (current: T) => T): Promise<T> {
    return this.enqueue(async () => {
      const current = await this.read();
      const draft = structuredClone(current);
      const next = mutate(draft);
      const unchanged = next === current || (next === draft && JSON.stringify(draft) === JSON.stringify(current));
      if (unchanged) return structuredClone(current);
      await this.writeRaw(next);
      return structuredClone(next);
    });
  }

  /** Reload from disk, discarding the in-memory cache. Queued behind any write,
   *  so it never reads a file mid-save. */
  async reload(): Promise<T> {
    const value = await this.enqueue(async () => {
      this.generation++;
      this.cache = null;
      return this.read();
    });
    return structuredClone(value);
  }

  /** Whether the file would not parse and nothing has been saved over the
   *  defaults this process serves in its place. */
  get servingDefaultsForCorrupt(): boolean {
    return this.corruptLoad && this.cache === this.defaultValue;
  }
}
