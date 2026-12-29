// Generic JSON persistence over userData. Every store is an instance of this class.

import * as fs from "fs/promises";
import * as path from "path";

import { getUserDataPath } from "./app-paths.js";
import { errnoCode, errorMessage, isNotFound } from "./errors.js";
import { adoptLegacyStoreFile } from "./store-file-adoption.js";
import type { RestoreCheck } from "./restore-check.js";
import { registerStore, type RenamedFrom, type StoreClass } from "./store-registry.js";
import { WriteQueue, atomicWrite } from "./write-queue.js";
import { fileExists } from "./file-exists.js";
import { JsonParseError, parseJson } from "./parse-json.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import { describeKept, unreadIn, type EntryProblem } from "./kept-entries.js";

export class StoreReadError extends Error {
  readonly code: string;
  /** A read failure makes the store temporarily unavailable. */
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
  /** What `split` would set aside of a file's contents, named, or null. Says nothing. */
  describe?: (contents: unknown) => string | null;
}

/**
 * A list store's `keep` for entries no reader can use (a hand edit, an old file,
 * a backup): `problem` says what is wrong with one, or null when it reads. Each
 * is left out of what the store serves, named on one `[tag]` line (the file, its
 * place, its id and name when it has text ones, and the problem), and written
 * back at the place it held on every save, so an edit to the rest neither drops
 * nor rewrites it. The line is said again only when a read finds a different set
 * (a restore), not on every read.
 */
export function keepUnreadableEntries<E>(filename: string, tag: string, problem: EntryProblem): KeepAside<E[]> {
  let said = "";
  return {
    split(parsed) {
      const kept = unreadIn(parsed, problem);
      const places = new Set(kept.map(({ at }) => at));
      const value = parsed.filter((_, at) => !places.has(at));
      // Said once per set of entries, not per place: a save that moves one (the
      // list around it shortened) and the read after it are the same news.
      const print = JSON.stringify(kept.map(({ entry, why }) => `${JSON.stringify(entry)} ${why}`).sort());
      if (print !== said && kept.length > 0) {
        console.warn(`[${scrub(tag)}] ${scrub(filename)}: skipped ${scrub(kept.length)} entry(s) no reader can use, and kept them in the file as they are: ${scrub(describeKept(kept), 1000)}`);
      }
      said = print;
      return kept.length === 0 ? { value: parsed, kept: undefined } : { value, kept: kept.map(({ at, entry }) => ({ at, entry })) };
    },
    join(value, kept) {
      const out: unknown[] = [...value];
      for (const { at, entry } of kept as { at: number; entry: unknown }[]) out.splice(Math.min(at, out.length), 0, entry);
      return out;
    },
    describe(contents) {
      const kept = Array.isArray(contents) ? unreadIn(contents, problem) : [];
      return kept.length > 0 ? `${filename}: ${describeKept(kept)}` : null;
    },
  };
}

/**
 * keepUnreadableEntries for lists held in fields of an object store, one
 * `problem` per field: what a field's list holds that no reader can use is kept
 * aside and written back into that list, named on the line as `<file>'s <field>`.
 * A field that is not a list is left to the store's own reading.
 */
export function keepUnreadableEntriesIn<T extends object>(filename: string, tag: string, fields: Record<string, EntryProblem>): KeepAside<T> {
  const lists = Object.entries(fields).map(([field, problem]) => [field, keepUnreadableEntries<unknown>(`${filename}'s ${field}`, tag, problem)] as const);
  return {
    split(parsed) {
      const value = { ...parsed } as Record<string, unknown>;
      const kept: Record<string, unknown> = {};
      for (const [field, list] of lists) {
        const held = value[field];
        if (!Array.isArray(held)) continue;
        const split = list.split(held);
        value[field] = split.value;
        if (split.kept !== undefined) kept[field] = split.kept;
      }
      return Object.keys(kept).length === 0 ? { value: parsed, kept: undefined } : { value: value as T, kept };
    },
    join(value, kept) {
      const out = { ...value } as Record<string, unknown>;
      for (const [field, list] of lists) {
        const held = (kept as Record<string, unknown>)[field];
        if (held !== undefined) out[field] = list.join(Array.isArray(out[field]) ? (out[field] as unknown[]) : [], held);
      }
      return out;
    },
    describe(contents) {
      if (typeof contents !== "object" || contents === null) return null;
      const named = lists.map(([field, list]) => list.describe!((contents as Record<string, unknown>)[field])).filter((d) => d !== null);
      return named.length > 0 ? named.join("; ") : null;
    },
  };
}

type JsonKind = "list" | "object" | "other";

interface ConfigStoreOptions<T> extends StoreOptions<T> {
  restoreCheck: RestoreCheck;
}

const anySavedListeners: (() => void)[] = [];

  /** Queue retries when any store write lands. The callback runs synchronously and must defer I/O. */
export function onAnyStoreSaved(listener: () => void): void {
  anySavedListeners.push(listener);
}

/** What a copy of a store's file set aside as corrupt is named after: `<file>.corrupt-<time>`. */
const SET_ASIDE = ".corrupt-";

/**
 * The copies of the store file `filename` a store set aside as corrupt, by name, sorted:
 * none when the data folder does not exist yet. A listing that fails throws. A reader
 * whose answer to an empty store would lose something asks it (the stage-plot tidy, the
 * updater's hold on a record lost with only its corrupt copy left).
 */
export async function setAsideCopies(filename: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(getUserDataPath());
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  return names.filter((f) => f.startsWith(`${filename}${SET_ASIDE}`)).sort();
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
  private readFailure: StoreReadError | null = null;
  // Refuse saves until restart because state built from defaults could replace the file.
  private servedDefaults: StoreReadError | null = null;
  private corruptLoad = false;
  // Whether the last read found no file at all.
  private noFile = false;
  private filePath: string | null = null;
  // What options.keep took out of the last file read, written back on each save.
  private kept: unknown = undefined;
  // Whether `kept` is what the file holds: false until a read has looked, so a
  // save made before any read looks first rather than drop what it never saw.
  private keptKnown = false;
  private writes = new WriteQueue();
  // Told after every write that landed. See onSaved().
  private savedListeners: ((previous: T | null, next: T) => void)[] = [];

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
      jsonKinds: options.kinds ?? [jsonKind(defaultValue)],
      keptIn: options.keep?.describe,
      rewrite: async () => this.save(await this.load()),
    });
  }

  /** Runs synchronously after a write lands, with the prior cached value (if any) and the new value. */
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
    if (this.options.keep && !this.keptKnown) await this.readKept();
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
      if (!isNotFound(err)) readError = err;
    }
    // A save or reload during this read makes these bytes stale.
    if (this.generation !== generation) return this.cache ?? this.read();
    if (this.cache !== null) return this.cache;
    if (readError !== null) {
      this.readFailed(readError);
      return this.defaultValue;
    }
    if (this.readFailure) {
      console.log(`[data-store] ${this.filename} is readable again; restart the server to save to it`);
      this.readFailure = null;
    }
    this.noFile = raw === null;
    if (raw === null) {
      this.forgetKept();
      this.cache = this.defaultValue;
      return this.cache;
    }
    const read = this.classify(raw);
    if (read.corrupt !== null) {
      const corrupt = read.corrupt;
      this.forgetKept();
      // Install defaults before awaiting quarantine so a concurrent save can replace them.
      this.corruptLoad = true;
      this.cache = this.defaultValue;
      // A write already under way counts as one begun since: its file may land
      // during the rename too.
      const writesBefore = this.writesBegun - this.writing;
      await this.moveAside(filePath, corrupt);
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
    let parsed = read.parsed;
    // Normalize outside the parse check so a normalizer bug cannot quarantine the file.
    if (this.options.keep) {
      const { value, kept } = this.options.keep.split(parsed);
      parsed = value;
      this.kept = kept;
      this.keptKnown = true;
    }
    this.cache = this.options.normalize ? this.options.normalize(parsed) : parsed;
    return this.cache;
  }

  /** The file is gone or set aside: nothing of it is held to write back. */
  private forgetKept(): void {
    this.kept = undefined;
    this.keptKnown = true;
  }

  /**
   * What the file holds that `keep` sets aside, for a save made before any read
   * (writeRaw): read in the write queue, so nothing lands between. A file that is
   * not there holds nothing to keep; one that does not parse as the kind this
   * store keeps is moved aside first, as a read moves it; one that cannot be read
   * fails the save, since the write would replace it.
   */
  private async readKept(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(await this.getFilePath(), "utf-8");
    } catch (err) {
      if (isNotFound(err)) return this.forgetKept();
      // A file that cannot be read is not an empty one: replacing it would lose
      // what it holds, so the save fails and says why.
      throw new StoreReadError(this.filename, err, "was not saved: it could not be read, and saving would replace what it holds");
    }
    const { parsed, corrupt } = this.classify(raw);
    if (corrupt !== null) {
      // Quarantined as a read quarantines it, before the save replaces it.
      const failed = await this.moveAside(await this.getFilePath(), corrupt);
      // Not moved aside, so the save would replace it: the save fails instead.
      if (failed !== null) throw new StoreReadError(this.filename, new Error(failed), "was not saved: it could not be read as this store keeps it, nor moved aside, and saving would replace it");
      // Only now: while the file is still there, the next save has to look again.
      this.forgetKept();
      return;
    }
    this.kept = this.options.keep!.split(parsed).kept;
    this.keptKnown = true;
  }

  /**
   * The file's bytes as this store reads them, or why it cannot use them: they
   * will not parse, or they are valid JSON of a kind no reader expects (`null`, a
   * number, a list where the store keeps an object, or the reverse; a `null`
   * settings.json made every boot exit, and a normalizer is only ever handed the
   * kind it was written for).
   */
  private classify(raw: string): { parsed: T; corrupt: null } | { parsed?: undefined; corrupt: string } {
    let parsed: T;
    try {
      parsed = parseJson(raw, this.filename) as T;
    } catch (err) {
      // Where it broke, never the parse message: that quotes the file, and
      // settings.json can hold credentials (see parse-json.ts).
      const at = err instanceof JsonParseError && err.line !== null ? `, at line ${err.line}, column ${err.column}` : "";
      return { corrupt: `could not be parsed (corrupt${at})` };
    }
    const kinds = this.options.kinds ?? [jsonKind(this.defaultValue)];
    const got = jsonKind(parsed);
    if (kinds.includes("other") || kinds.includes(got)) return { parsed, corrupt: null };
    const held = got === "other" ? (parsed === null ? "null" : `a ${typeof parsed}`) : KIND_WORDS[got];
    return { corrupt: `holds ${held}, not ${kinds.map((k) => KIND_WORDS[k]).join(" or ")}` };
  }

  /** Move a file this store cannot use aside as `<file>.corrupt-<time>`, or copy it
   *  there when it will not move (another program holds it), saying so on [data-store].
   *  Best-effort: the line says when neither worked, and why is returned, or null. */
  private async moveAside(filePath: string, corrupt: string): Promise<string | null> {
    // What fails (choosing a free name, the rename, the copy) is said and returned,
    // never thrown out of a read.
    let aside = `${filePath}${SET_ASIDE}${Date.now()}`;
    let failure: string | null = null;
    let unmoved: string | null = null;
    try {
      // A name no copy has yet: two set aside in one millisecond must not replace each other.
      for (let n = 1; await fileExists(aside); n++) aside = `${filePath}${SET_ASIDE}${Date.now()}-${n}`;
      try {
        await fs.rename(filePath, aside);
      } catch (err) {
        // Gone already: a read and a save both found it, and the other moved it.
        if (isNotFound(err)) return null;
        unmoved = errorMessage(err);
        // The last start may have copied it already: one that keeps failing must not fill the disk.
        const bytes = await fs.readFile(filePath);
        const last = (await setAsideCopies(this.filename)).at(-1);
        const lastPath = last && path.join(path.dirname(filePath), last);
        if (lastPath && bytes.equals(await fs.readFile(lastPath))) aside = lastPath;
        else await atomicWrite(aside, bytes);
      }
    } catch (err) {
      failure = unmoved === null ? errorMessage(err) : `${unmoved}; nor copied: ${errorMessage(err)}`;
    }
    console.error(
      failure === null
        ? `[data-store] ${scrub(this.filename)} ${scrub(corrupt)}. ${unmoved === null ? "Moved aside" : `Could not be moved aside (${scrubCause(unmoved)}), so copied`} to ${scrub(path.basename(aside))} and starting fresh; recover what it held from that copy.`
        : `[data-store] ${scrub(this.filename)} ${scrub(corrupt)} and could not be moved aside (${scrubCause(failure)}); starting fresh. Copy ${scrub(this.filename)} somewhere safe before the next save replaces it.`,
    );
    return failure;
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

  /** Whether the last read found no file, and so served the defaults. */
  get foundNoFile(): boolean {
    return this.noFile;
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

  /** Whether the file last read holds entries `keep` set aside: a list that reads
   *  as empty is not an empty one then. */
  keepsAside(): boolean {
    return this.kept !== undefined;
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

  /** Mutate a draft within the write queue. An unchanged draft skips disk writes on kiosk probes. */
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
