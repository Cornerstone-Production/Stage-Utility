// Secret store. Each integration gets one secret slot.
// Secrets are stored as an encrypted JSON blob at userData/secrets.bin,
// using the AES-256-GCM backend in encryption.ts.

import * as fs from "fs/promises";
import * as path from "path";

import { getEncryptionBackend } from "./encryption.js";
import { getUserDataPath } from "./app-paths.js";
import { externKeyed } from "../types/extern-keyed.js";
import { errorMessage, isNotFound } from "./errors.js";
import { WriteQueue, atomicWrite } from "./write-queue.js";
import { scrub, scrubError } from "./scrub.js";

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
 * cache, and so in the file: reads skip them (getSecrets) and a save carries
 * them along (putSlot), because an operator's data is not ours to tidy away.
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
 * THE rule for writing a slot, for every writer below: a save owns the slot's
 * TEXT entries and replaces them with `text`; every other entry in the slot is
 * carried along untouched. Callers only ever read text (getSecrets), so a save
 * that rebuilt the slot from that read silently erased what an operator wrote.
 * An empty `text` clears the slot's text, and the slot with it when nothing
 * else is in it.
 *
 * The only thing ever dropped is what a save cannot coexist with: a non-text
 * entry under a key the save sets, or a slot that is not an object when the
 * save sets something into it. Each is named on a tagged line, never its value.
 */
function putSlot(blob: SecretsBlob, id: string, text: Record<string, string>): string[] {
  const dropped: string[] = [];
  const old = (blob as Record<string, unknown>)[id];
  const setsAny = Object.keys(text).length > 0;
  if (old !== undefined && !isRecord(old)) {
    if (!setsAny) return dropped;
    dropped.push(`${scrub(id)} (${kindOf(old)}, not a slot)`);
  }
  const kept = (isRecord(old) ? Object.entries(old) : []).filter(([k, v]) => {
    if (typeof v === "string") return false;
    if (!Object.hasOwn(text, k)) return true;
    dropped.push(`${scrub(id)}.${scrub(k)} (${kindOf(v)})`);
    return false;
  });
  const next = { ...Object.fromEntries(kept), ...text };
  if (Object.keys(next).length === 0) delete blob[id];
  else blob[id] = next as Record<string, string>; // may carry non-text entries the type does not name
  return dropped;
}

class SecretsStore {
  private cache: SecretsBlob | null = null;
  private filePath: string | null = null;
  /** In-flight load, so concurrent callers share one decrypt. */
  private loading: Promise<SecretsBlob> | null = null;
  /** The file on disk exists but could not be read — do not overwrite it blind. */
  private unreadable = false;
  /** Serialises saves. Integration config, wireless config and the boot-time
   *  migration all write this file, several from unauthenticated LAN routes. */
  private writes = new WriteQueue();

  private async getFilePath(): Promise<string> {
    if (!this.filePath) {
      const userDataPath = getUserDataPath();
      await fs.mkdir(userDataPath, { recursive: true });
      this.filePath = path.join(userDataPath, "secrets.bin");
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
      // NOT the absence of secrets. This used to rethrow, which was worse than the
      // bug it guarded: getSecrets is awaited unguarded inside
      // integrationManager.init(), itself a top-level await, so an unreadable file
      // stopped the appliance booting at all and it kept dying on every supervisor
      // restart. Degrade the way an undecryptable file does — empty, loudly, file
      // untouched — and let the `unreadable` flag protect the bytes on the next
      // save. That flag is what preserves the data; rejecting here never did.
      return this.giveUp(
        `secrets.bin could not be read (${(err as NodeJS.ErrnoException)?.code ?? "error"}). ` +
          "Starting with no secrets; the file has been left untouched. Fix the " +
          "permissions or the mount and restart to recover in place.",
        err,
      );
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
      // an empty blob that the next save overwrote. It is damage, not a key
      // problem, and says so: unreadable, kept aside before a save.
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
      // The file exists and did not yield secrets. Two very different causes look
      // identical here: the ciphertext is damaged, OR the key is wrong/missing
      // (a malformed $STAGE_UTILITY_KEY, a key file on a mount that is not up yet,
      // a key file that is not 32 bytes — encryption.ts even generates a fresh key
      // when the file is absent, which fails the auth tag on a perfectly good
      // file). In the key cases the file is intact and fixing the key recovers
      // everything, so moving it aside now would turn a recoverable problem into a
      // permanent one.
      //
      // So nothing is renamed here. The file stays exactly where it is, and the
      // flag makes the NEXT save preserve it first — a save is the only moment
      // where the old bytes were actually at risk.
      return this.giveUp(
        "secrets.bin exists but could not be read — wrong or unavailable " +
          "encryption key, or damaged ciphertext. Starting with no secrets; the file " +
          "has been left untouched. Restore the original key and restart to recover " +
          "in place. Re-entering credentials will set it aside as secrets.bin.unreadable-*.",
        err,
      );
    }
  }

  /** The file exists and did not yield secrets: start empty, leave it alone, and flag it so the next save sets it aside first. */
  private giveUp(message: string, err?: unknown): SecretsBlob {
    this.unreadable = true;
    console.error(`[secrets] ${message}`, ...(err === undefined ? [] : [scrubError(err)]));
    this.cache = emptyBlob();
    return this.cache;
  }

  /** Encrypt and write one blob. Throws on any failure; writes nothing else. */
  private async writeBlob(blob: SecretsBlob): Promise<void> {
    const backend = getEncryptionBackend();
    const filePath = await this.getFilePath();

    // The load could not read the existing file, and we are about to write over
    // it. THIS is the moment the old bytes are at risk, so preserve them now
    // rather than on the read — an operator who fixes the key and restarts never
    // reaches here, and gets their secrets back in place.
    if (this.unreadable) {
      const kept = `${filePath}.unreadable-${Date.now()}`;
      try {
        await fs.rename(filePath, kept);
        console.error(
          `[secrets] kept the unreadable secrets.bin as ${kept} before writing a new one.`,
        );
        // Cleared only once the old bytes are SAFELY ASIDE. It used to clear
        // whether the rename worked or not, which spent the one-time
        // preservation on a rename that had not happened: the file was still
        // sitting there unreadable and the next save would overwrite it.
        this.unreadable = false;
      } catch (err) {
        // Genuinely best-effort — the write below still proceeds, because an
        // operator re-entering a credential is how they recover from this and
        // refusing the save would strand them. But it is said out loud, and the
        // flag stays set so the next save tries again.
        console.error(
          `[secrets] could not set the unreadable secrets.bin aside as ${kept}: ` +
            `${scrub(errorMessage(err), 1000)}. Writing the new file over it.`,
        );
      }
    }

    const json = JSON.stringify(blob);
    const body = (await backend.isAvailable())
      ? await backend.encrypt(json)
      : Buffer.from(json, "utf-8");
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
      // A deep copy, so no mutator can edit a cached slot in place, and so a slot
      // that is not an object (see reportNonText) is written back as it was
      // rather than respread.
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
      for (const what of dropped) console.error(`[secrets] replaced ${what} in secrets.bin with what was saved.`);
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
   * Is the file on disk present but unreadable — a wrong key, or damaged bytes?
   *
   * For a caller that would write of its OWN accord rather than because the
   * operator asked it to. An operator-initiated save must still go through:
   * re-entering a credential is how someone recovers from this, and persist()
   * sets the old bytes aside as secrets.bin.unreadable-* first so nothing is
   * lost. But a save nobody asked for spends that one-time preservation on the
   * operator's behalf, and after it the old file is no longer IN PLACE — so
   * fixing the key and restarting stops recovering on its own, which is the
   * whole point of not renaming on the read.
   *
   * The boot-time credential migration in integration-manager is that caller.
   * Loads first, because "unreadable" is not known until something has tried.
   */
  async isUnreadable(): Promise<boolean> {
    await this.load();
    return this.unreadable;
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
