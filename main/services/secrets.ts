// Secret store. Each integration gets one secret slot.
// Secrets are stored as an encrypted JSON blob at userData/secrets.bin,
// using the AES-256-GCM backend in encryption.ts.

import * as fs from "fs/promises";
import * as path from "path";

import { EncryptionKeyUnavailable, getEncryptionBackend, keySource } from "./encryption.js";
import { getUserDataPath } from "./app-paths.js";
import { externKeyed } from "../types/extern-keyed.js";
import { errorMessage, isNotFound } from "./errors.js";
import { WriteQueue, atomicWrite } from "./write-queue.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";

type SecretsBlob = Record<string, Record<string, string>>;

/**
 * An empty blob with NO PROTOTYPE.
 *
 * The keys are integration ids, and those arrive on HTTP bodies — so this is the
 * same hazard as any externally-keyed table (see main/types/extern-keyed.ts),
 * plus one that is specific to a store: on an ordinary object
 * `blob["__proto__"] = { token: "..." }` does not add a property at all, it
 * REPLACES the object's prototype. JSON.stringify then writes `{}` and the
 * credential is gone, while `getSecrets("__proto__")` goes on answering with it
 * out of the prototype chain — a value the cache claims and the file does not
 * hold, which is the whole thing this file has to stop.
 */
const emptyBlob = (): SecretsBlob => externKeyed({} as SecretsBlob);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a slot holds as text, which is all any caller reads or writes. */
const textOf = (slot: unknown): Record<string, string> =>
  Object.fromEntries(isRecord(slot) ? Object.entries(slot).filter(([, v]) => typeof v === "string") : []) as Record<string, string>;

const kindOf = (v: unknown): string => (v === null ? "null" : typeof v);

/**
 * Say, once per load, which entries of the parsed file are not text: a slot that
 * is not an object, or a field that is not a string. A hand-edited or damaged
 * secrets.bin decrypts and parses fine, so this is the one place that sees it.
 * Names only, never a value (these are credentials). The entries stay in the
 * cache, and so in the file: reads skip them (getSecrets) and a save of
 * the slot that holds one replaces it and says so (putSlot).
 */
function reportNonText(blob: SecretsBlob): void {
  for (const [id, slot] of Object.entries(blob as Record<string, unknown>)) {
    const bad = isRecord(slot)
      ? Object.entries(slot).filter(([, v]) => typeof v !== "string").map(([k, v]) => `${id}.${k} (${kindOf(v)})`)
      : [`${id} (${kindOf(slot)}, not a slot)`];
    for (const what of bad) {
      console.error(`[secrets] ${scrub(what, 200)} in secrets.bin is not text, so it reads as absent. The file has been left untouched.`);
    }
  }
}

/**
 * THE rule for writing a slot, for every writer below: a save replaces the slot
 * with `text` (none removes it). Callers only ever read text (getSecrets), so a
 * non-text entry the slot held (see reportNonText) goes with it, and is returned
 * by name for commit() to log once the write has landed. Never a value.
 */
function putSlot(blob: SecretsBlob, id: string, text: Record<string, string>): string[] {
  const old = (blob as Record<string, unknown>)[id];
  const dropped = isRecord(old)
    ? Object.entries(old).filter(([, v]) => typeof v !== "string").map(([k, v]) => `${scrub(id)}.${scrub(k)} (${kindOf(v)})`)
    : old === undefined ? [] : [`${scrub(id)} (${kindOf(old)}, not a slot)`];
  if (Object.keys(text).length === 0) delete blob[id];
  else blob[id] = { ...text };
  return dropped;
}

/** Where the encrypted secrets live. encryption.ts reads it to tell a fresh
 *  install, which may get a new key, from one whose secrets a new key would lose. */
export function secretsFilePath(): string {
  return path.join(getUserDataPath(), "secrets.bin");
}

/**
 * Saved secrets cannot be used and nothing is written while secrets.bin is there: a
 * save fails with this. A 503 whose message names no path, for the browser;
 * `source` is the file, for the log.
 */
export class SecretsUnavailable extends Error {
  readonly status = 503;
  constructor(
    readonly source: string,
    message: string,
  ) {
    super(message);
    this.name = "SecretsUnavailable";
  }
}

/** The one [encryption] line for a secrets.bin that cannot be used, path whole. */
function sayUnavailable(err: { source: string; message: string }, cause?: unknown): void {
  const why = cause === undefined ? "" : ` (${scrubCause(errorMessage(cause))})`;
  console.error(`[encryption] ${scrub(err.source, 4096)}: ${scrub(err.message, 2000)}${why}`);
}

class SecretsStore {
  private cache: SecretsBlob | null = null;
  private filePath: string | null = null;
  /** In-flight load, so concurrent callers share one decrypt. */
  private loading: Promise<SecretsBlob> | null = null;
  /** The file on disk exists but could not be read — do not overwrite it blind. */
  private unreadable = false;
  /** secrets.bin is there and cannot be read (the key, or the file): every save
   *  fails with this, and nothing renames or writes the file. */
  private unavailable: EncryptionKeyUnavailable | SecretsUnavailable | null = null;
  /** Serialises saves. Integration config, wireless config and the boot-time
   *  migration all write this file, several from unauthenticated LAN routes. */
  private writes = new WriteQueue();

  private async getFilePath(): Promise<string> {
    if (!this.filePath) {
      const userDataPath = getUserDataPath();
      await fs.mkdir(userDataPath, { recursive: true });
      this.filePath = secretsFilePath();
    }
    return this.filePath;
  }

  private async load(): Promise<SecretsBlob> {
    if (this.cache !== null) return this.cache;
    // Callers arrive concurrently (wireless-manager hydrates every connection
    // through Promise.all), and without this each one decrypts separately and
    // logs its own copy of any failure.
    if (!this.loading) {
      this.loading = this.loadOnce().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private async loadOnce(): Promise<SecretsBlob> {
    const filePath = await this.getFilePath();

    let raw: Buffer;
    try {
      raw = await fs.readFile(filePath);
    } catch (err) {
      // No file yet is the ordinary first run — nothing is at risk, so no flag.
      if (isNotFound(err)) {
        this.cache = emptyBlob();
        return this.cache;
      }
      // Anything else — EACCES after a restore changed ownership, EIO on a dying
      // card, EPERM on a data dir mounted late — means a file we could not read,
      // NOT the absence of secrets, and quite possibly a good one. Rejecting here
      // once stopped the appliance booting (getSecrets is awaited inside
      // integrationManager.init(), a top-level await). So: secrets read as unset,
      // and a save is refused, never renaming or writing the file, so fixing the
      // permissions and restarting recovers everything in place.
      const code = (err as NodeJS.ErrnoException)?.code ?? "error";
      this.unavailable = new SecretsUnavailable(
        filePath,
        `Saved secrets are unavailable: secrets.bin could not be read (${code}), and nothing is saved over it while it is there. ` +
          "Fix its permissions (the service user must be able to read it) or the mount it is on, and restart.",
      );
      sayUnavailable(this.unavailable);
      this.cache = emptyBlob();
      return this.cache;
    }

    const backend = getEncryptionBackend();
    try {
      // externKeyed, not a bare parse: the file is JSON somebody could have
      // hand-edited or restored, and a top-level "__proto__" or "constructor"
      // key in it would otherwise be reachable by inheritance from every other
      // lookup into the blob.
      const parsed: unknown = JSON.parse(
        (await backend.isAvailable()) ? await backend.decrypt(raw) : raw.toString("utf-8"),
      );
      // A file that is not an object at all (a number, an array) used to become
      // an empty blob that the next save overwrote. The key is right (it
      // decrypted), so it is damage: the next save sets it aside by rename first.
      if (!isRecord(parsed)) {
        return this.giveUp(
          `secrets.bin decrypts but is not a JSON object (it holds ${Array.isArray(parsed) ? "a list" : kindOf(parsed)}), ` +
            "so the file is damaged, whatever the key. Starting with no secrets; the file has been left untouched. " +
            "Re-entering credentials will set it aside as secrets.bin.unreadable-*.",
        );
      }
      this.cache = externKeyed(parsed as SecretsBlob);
      reportNonText(this.cache);
      return this.cache;
    } catch (err) {
      // The file exists and did not decrypt. A key that is wrong or unusable and
      // damaged ciphertext look the same here, and in the key cases the file is
      // intact and the right key recovers everything. So nothing is written while
      // it exists: secrets read as unset and a save fails with the reason
      // (writeBlob), never setting the file aside or writing it under this key.
      if (err instanceof EncryptionKeyUnavailable) {
        // The key itself said why on [encryption] at boot.
        this.unavailable = err;
      } else {
        this.unavailable = new EncryptionKeyUnavailable(
          keySource(),
          "does not decrypt secrets.bin (it was written under a different key, or is damaged)",
          "Put back the key that wrote it and restart. To give up the stored credentials instead, move secrets.bin aside and restart.",
          "nothing is saved under it while secrets.bin is there",
        );
        sayUnavailable(this.unavailable, err);
      }
      this.cache = emptyBlob();
      return this.cache;
    }
  }

  /** The file decrypts but is damaged: start empty, leave it alone, and flag it so the next save sets it aside first. */
  private giveUp(message: string, err?: unknown): SecretsBlob {
    this.unreadable = true;
    console.error(`[secrets] ${message}`, ...(err === undefined ? [] : [scrubError(err)]));
    this.cache = emptyBlob();
    return this.cache;
  }

  /** Encrypt and write one blob. Throws on any failure; writes nothing else. */
  private async writeBlob(blob: SecretsBlob): Promise<void> {
    if (this.unavailable) throw this.unavailable;
    const backend = getEncryptionBackend();
    const filePath = await this.getFilePath();
    // Encrypted before anything on disk is touched: a key that cannot be used
    // (EncryptionKeyUnavailable) fails the save here, with secrets.bin where it
    // was, so fixing the key recovers every credential in place.
    const json = JSON.stringify(blob);
    const body = (await backend.isAvailable())
      ? await backend.encrypt(json)
      : Buffer.from(json, "utf-8");

    // The file is damaged (see giveUp) and this save would replace it: set it
    // aside by rename first. A rename that fails refuses the save; nothing is
    // ever written over it.
    if (this.unreadable) {
      const kept = `${filePath}.unreadable-${Date.now()}`;
      try {
        await fs.rename(filePath, kept);
      } catch (err) {
        const refusal = new SecretsUnavailable(
          filePath,
          `Saved secrets are unavailable: secrets.bin is damaged and could not be set aside (${(err as NodeJS.ErrnoException)?.code ?? "error"}), ` +
            "and nothing is written over it. Move it aside by hand and save again.",
        );
        sayUnavailable(refusal);
        throw refusal;
      }
      this.unreadable = false;
      console.error(`[encryption] ${scrub(filePath, 4096)}: damaged, so it was kept as ${scrub(kept, 4096)} before a new one was written.`);
    }

    // Atomic, and with a uniquely-named scratch file — see write-queue.ts.
    await atomicWrite(filePath, body, { mode: 0o600 });
  }

  /**
   * Apply `mutate` and save — CACHE LAST, and inside the write queue.
   *
   * The order is the whole point. This used to mutate the cached blob and then
   * persist, with nothing to undo the mutation when the persist threw: a save
   * onto a read-only data directory answered EACCES, and every read until the
   * next restart went on reporting the value that had never reached disk. That
   * is the repository's own "a failed save read as saved" failure.
   *
   * A rollback is NOT the fix, and this is why it is written this way instead.
   * The whole file is re-encrypted per save and the queue only serialises the
   * WRITES, so with the mutation outside the queue two callers interleave:
   *
   *   A mutates its slot, B mutates its slot, A's write runs (carrying BOTH
   *   changes) and fails. A restores its own slot — and takes B's change out of
   *   the cache with it, though B has not failed. B's write then runs over the
   *   rolled-back blob and B is lost from the file too, silently.
   *
   * Mutating INSIDE the queue removes the interleaving instead of trying to
   * unwind it. Each caller builds its next blob from the cache as it stands when
   * its turn comes — so it already contains every earlier committed change — and
   * the cache only moves once the bytes are down. A failure leaves the cache
   * byte-for-byte what a fresh load from disk would give, and is RETHROWN so the
   * caller can tell a save that landed from one that did not.
   */
  private async commit(mutate: (blob: SecretsBlob) => string[]): Promise<void> {
    // Outside the queue: the decrypt has nothing to serialise against, and
    // loadOnce already shares one in-flight read between concurrent callers.
    await this.load();
    return this.writes.enqueue(async () => {
      // A deep copy, so no mutator can edit a cached slot in place.
      // Re-read rather than `?? {}` if the cache is somehow gone by the time our
      // turn comes: starting from empty here would write a blob with every other
      // credential missing, which is the one outcome worse than not saving.
      const base = this.cache ?? (await this.load());
      const next = externKeyed(structuredClone(base));
      const dropped = mutate(next);
      try {
        await this.writeBlob(next);
      } catch (err) {
        console.error(
          `[secrets] save FAILED (${scrub(errorMessage(err), 1000)}). Nothing was changed in memory ` +
            "either, so the value being read now is the one the file still holds. Fix " +
            "the permissions or the mount and save again.",
        );
        throw err;
      }
      this.cache = next;
      // After the bytes are down, so the line is never about a save that failed.
      for (const what of dropped) console.error(`[secrets] dropped ${what} from secrets.bin: the save replaced its slot.`);
    });
  }

  /** One integration's slot. A COPY, of its text fields: the cache only ever changes through
   *  commit(), so handing out the live object would let a caller edit it into
   *  disagreeing with the file without ever writing. */
  async getSecrets(integrationId: string): Promise<Record<string, string>> {
    // Text only: anything else in the file reads as absent (see reportNonText).
    return textOf((await this.load())[integrationId]);
  }

  /**
   * Why a write nobody asked for should not happen now, or null. For the boot-time
   * credential migration in integration-manager, which would write of its own
   * accord: while secrets.bin cannot be read (the key, or the file) every save is
   * refused anyway, and while it is damaged the first save sets it aside, which
   * should be the operator's save, not one made on their behalf. Loads first,
   * because neither is known until something has tried.
   */
  async notNow(): Promise<string | null> {
    await this.load();
    if (this.unavailable) return this.unavailable.message;
    if (this.unreadable) return "secrets.bin is damaged; a credential saved in Settings sets it aside first";
    return null;
  }

  /**
   * Why a config restore must not run now, or null. A restore clears every stored
   * credential it would move to a new address before it writes (restore-credentials.ts);
   * while secrets.bin cannot be read nothing can be cleared, and the restored addresses
   * would inherit credentials entered for others once the key is fixed. Refused whole,
   * before anything is paused or written, so the same restore succeeds once the key is
   * fixed and the server restarted, with no other step.
   */
  async restoreRefusal(): Promise<(Error & { status: number }) | null> {
    await this.load();
    const u = this.unavailable;
    if (!u) return null;
    const what = u.source.startsWith("$") ? u.source : path.basename(u.source);
    const fix = what === "secrets.bin" ? "Fix secrets.bin's permissions or the mount it is on" : `Fix the encryption key (${what})`;
    return Object.assign(
      new Error(
        `The restore was refused: the encryption key cannot be read (${what}), so the stored credentials this restore would ` +
          `move to new addresses cannot be cleared first. ${fix} and restart, then restore this backup again.`,
      ),
      { status: 503 },
    );
  }

  /** Throws the reason saves are refused, if they are: for a caller about to
   *  write something else that only makes sense with the secret beside it. */
  async assertWritable(): Promise<void> {
    await this.load();
    if (this.unavailable) throw this.unavailable;
  }

  /** Set one field. Throws if the save did not reach disk, having changed
   *  nothing in memory — see commit(). */
  async setSecret(integrationId: string, key: string, value: string): Promise<void> {
    await this.commit((blob) => putSlot(blob, integrationId, { ...textOf(blob[integrationId]), [key]: value }));
  }

  /** Replace a slot's text (see putSlot; none clears it). Same contract as setSecret. */
  async setSecrets(integrationId: string, secrets: Record<string, string>): Promise<void> {
    await this.commit((blob) => putSlot(blob, integrationId, secrets));
  }

  /**
   * Replace several slots' text in one write (see putSlot).
   *
   * The whole blob is re-encrypted and rewritten on every save, so a caller with
   * N things to store must not call setSecrets N times — wireless did, once per
   * connection, on every edit and on the boot migration. On a Pi's SD card that
   * is a visible stall on the request path, and it widens the window for any
   * concurrent write.
   */
  async setManySecrets(entries: Record<string, Record<string, string>>): Promise<void> {
    await this.commit((blob) => Object.entries(entries).flatMap(([id, secrets]) => putSlot(blob, id, secrets)));
  }

  /** Same contract as setSecret: a slot is gone from memory only once it is gone
   *  from the file. */
  async clearSecrets(integrationId: string): Promise<void> {
    await this.commit((blob) => putSlot(blob, integrationId, {}));
  }
}

export const secretsStore = new SecretsStore();
