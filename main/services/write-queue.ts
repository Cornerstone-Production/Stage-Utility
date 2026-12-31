// One queue per store serialises read-modify-write. A unique temp name per
// write keeps concurrent writers from sharing a scratch file.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { errnoCode } from "./errors.js";
import { scrub } from "./scrub.js";

// Declared in serial-queue.ts, which imports nothing from Node so the browser can use it too.
export { WriteQueue } from "./serial-queue.js";

/** Per-key WriteQueues: work under one key runs one at a time in the order it was
 *  queued, work under different keys does not wait for each other. A key's chain is
 *  dropped when its last piece of work settles, so keys that come and go (a venue)
 *  do not accumulate. A rejection never stops a chain. */
export class KeyedQueue {
  private readonly chains = new Map<string, Promise<unknown>>();

  /** Run `fn` after all prior work under `key` settles (success or failure). */
  enqueue<R>(key: string, fn: () => Promise<R>): Promise<R> {
    const run = (this.chains.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return run;
  }

  /** How many keys have work queued or running. */
  get busy(): number {
    return this.chains.size;
  }

  /** Resolves when the work queued under every key but `except` has settled. */
  async idle(except: readonly string[] = []): Promise<void> {
    await Promise.all([...this.chains].filter(([key]) => !except.includes(key)).map(([, tail]) => tail));
  }
}

let counter = 0;

/** Directory-sync failure codes already said, so a filesystem that refuses every one says so once. */
const dirSyncRefused = new Set<string>();

/**
 * Write `data` to `filePath` atomically and durably.
 *
 * The data goes to a temp file, which is fsynced before rename(2) replaces the
 * target: rename is atomic on one filesystem, so a reader never sees a partial
 * file, and the fsync is what makes that also true across a power cut. Without
 * it the rename can reach the card before the data, leaving an empty file. The
 * directory is fsynced after, so the rename itself survives one too.
 *
 * The temp name carries the pid and a counter so two processes or two
 * concurrent writers cannot collide on it.
 */
export async function atomicWrite(
  filePath: string,
  data: string | Uint8Array,
  opts: { mode?: number } = {},
): Promise<void> {
  const staged = await stageWrite(filePath, data, opts);
  try {
    await staged.commit();
  } catch (err) {
    await staged.discard();
    throw err;
  }
}

/** A write whose bytes are on disk beside its target, not yet in its place. */
export interface StagedWrite {
  readonly target: string;
  /** Rename it into place, then flush the directory. */
  commit(): Promise<void>;
  /** Remove the scratch file. Never throws: a leftover costs disk, nothing else. */
  discard(): Promise<void>;
}

const TEMP_PREFIX = ".";
const TEMP_SUFFIX = ".tmp";

/** The scratch name atomicWrite stages `base` under: `.<base>.<pid>.<n>.tmp`, beside the target. */
function writeTempName(base: string, pid: number, n: number): string {
  return `${TEMP_PREFIX}${base}.${pid}.${n}${TEMP_SUFFIX}`;
}

/**
 * Whether a file name is atomicWrite's scratch file, a write in flight or the
 * leftover of one that died. A reader that lists a directory skips these: the
 * rename can take the name away between the listing and the read.
 */
export function isWriteTempName(name: string): boolean {
  return (
    name.startsWith(TEMP_PREFIX) &&
    name.endsWith(TEMP_SUFFIX) &&
    /\.\d+\.\d+$/.test(name.slice(0, name.length - TEMP_SUFFIX.length))
  );
}

/**
 * atomicWrite's first half: the temp file written and fsynced, the target not
 * touched. For a writer that must have every one of several files staged before
 * it replaces any (a config restore). A failed stage leaves nothing behind.
 */
export async function stageWrite(
  filePath: string,
  data: string | Uint8Array,
  opts: { mode?: number } = {},
): Promise<StagedWrite> {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, writeTempName(path.basename(filePath), process.pid, ++counter));
  // Never leave scratch behind on a failed write — on a full disk that is the
  // one thing that makes the next attempt fail too.
  const discard = () => fs.rm(tmp, { force: true }).catch(() => {});
  try {
    const fh = await fs.open(tmp, "w", opts.mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (err) {
    await discard();
    throw err;
  }
  return {
    target: filePath,
    async commit() {
      await fs.rename(tmp, filePath);
      await syncDirectory(dir);
    },
    discard,
  };
}

/**
 * What fsync on a directory answers on a filesystem that does not do it: EINVAL
 * (Linux, for one that cannot sync this kind of file: some FUSE and network
 * mounts), ENOTSUP / EOPNOTSUPP (FUSE), EISDIR (a platform that will not open a
 * directory to sync it). ext4, vfat and APFS sync directories; Windows cannot
 * open one, so it is skipped before trying. A directory the process may write
 * but not read (EACCES, EPERM on the open) cannot be flushed either.
 */
const DIR_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);
const DIR_OPEN_REFUSED = new Set(["EACCES", "EPERM"]);

/**
 * fsync `dir`, so a rename into it survives a power cut. A directory that cannot
 * be flushed is said on [atomic-write], once per code, and does not fail the
 * write, which has landed. Any other failure (EIO: the card) is thrown.
 */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(dir, "r");
  } catch (err) {
    if (!DIR_OPEN_REFUSED.has(errnoCode(err) ?? "")) throw err;
    return dirNotFlushed(dir, err);
  }
  try {
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (!DIR_SYNC_UNSUPPORTED.has(errnoCode(err) ?? "")) throw err;
    dirNotFlushed(dir, err);
  }
}

function dirNotFlushed(dir: string, err: unknown): void {
  const code = errnoCode(err) ?? "error";
  if (dirSyncRefused.has(code)) return;
  dirSyncRefused.add(code);
  console.warn(
    `[atomic-write] could not flush the directory ${scrub(dir)} after a write (${code}); the write landed, ` +
      "but a power cut soon after one could undo it. Said once.",
  );
}
