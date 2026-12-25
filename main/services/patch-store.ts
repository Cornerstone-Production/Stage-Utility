// patch-store.ts — Persists the stage patch sheets. Each sheet (Analog, Dante,
// WSG, Monitoring, …) carries its own devices, default endpoint patch, variants,
// and weekly assignments. Backed by the generic DataStore (patch.json). See
// docs/patch-sheet/DESIGN.md.

import type { PatchFile, PatchSheet, PatchSheetKind } from "../types/stage.js";
import { broadcast } from "./broadcaster.js";
import { errorMessage } from "./errors.js";
import { DataStore, StoreReadError } from "./data-store.js";
import { normalizePatch, sheetNameDuplicates } from "./patch-shape.js";
import { asArray, asObject, checked } from "./restore-check.js";
import { scrub, scrubCause } from "./scrub.js";

const emptyAssignments = () => ({ byServiceType: {}, byPlan: {} });
function blankSheet(id: string, name: string, kind: PatchSheetKind): PatchSheet {
  return { id, name, kind, devices: [], endpoints: [], variants: [], assignments: emptyAssignments() };
}

// A fresh install ships with the four common patch surfaces; all are renamable /
// removable in the editor.
const seedSheets = (): PatchSheet[] => [
  blankSheet("analog", "Analog", "analog"),
  blankSheet("dante", "Dante", "dante"),
  blankSheet("wsg", "WSG", "network"),
  blankSheet("monitoring", "Monitoring", "monitor"),
];

const EMPTY: PatchFile = { sheets: seedSheets(), updatedAt: "" };

/** A file's save stamp in ms, for ordering saves. A file never saved by save() (the seed, an older build's or a
 *  hand-written one) has none, and is older than any that was. */
const stampMs = (updatedAt: string): number => {
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) ? ms : -Infinity;
};

/** The last moment a Date can hold. A stamp already there (only a hand-edited or restored file) is not stepped past it:
 *  toISOString() would throw, and every save after it would fail. */
const LAST_STAMP_MS = 8.64e15;

/**
 * Normalize any stored shape into the current multi-sheet PatchFile:
 *  - New shape (`{ sheets }`) → returned as-is.
 *  - Legacy single-patch (`{ devices, endpoints, variants, assignments }`) → its
 *    data becomes the "Analog" sheet, plus the other three seeded — so existing
 *    patches survive the upgrade untouched.
 * DataStore.load() returns the parsed file as-is (no merge), so no data is lost.
 */
function migrate(raw: PatchFile): PatchFile {
  const r = raw as unknown as Record<string, unknown> | null;
  if (r && Array.isArray(r.sheets)) return raw;
  const legacy = (r ?? {}) as Partial<PatchSheet> & { updatedAt?: string };
  const analog: PatchSheet = {
    ...blankSheet("analog", "Analog", "analog"),
    devices: legacy.devices ?? [],
    endpoints: legacy.endpoints ?? [],
    variants: legacy.variants ?? [],
    assignments: legacy.assignments ?? emptyAssignments(),
  };
  return {
    sheets: [analog, blankSheet("dante", "Dante", "dante"), blankSheet("wsg", "WSG", "network"), blankSheet("monitoring", "Monitoring", "monitor")],
    updatedAt: legacy.updatedAt ?? "",
  };
}

/**
 * The patch was saved and announced, but something that follows it (the stage plot points) could
 * not be brought up to date. The message is the whole instruction: saving again retries it.
 */
export class PatchLinksNotUpdated extends Error {
  constructor(cause: unknown) {
    super("The patch was saved, but the stage plot connection points could not be updated to follow it. Saving the patch again retries it.", { cause });
    this.name = "PatchLinksNotUpdated";
  }
}

/** A save made from an older patch than the one stored: another window saved since the page read it. Nothing is written. */
export class PatchStale extends Error {
  readonly code = "stale";
  /** `current` is the stored file's updatedAt: a page that keeps its own changes saves them over it from there. */
  constructor(readonly current: string) {
    super("The patch was saved from another window since this page loaded it. Your changes are not saved.");
    this.name = "PatchStale";
  }
}

/** A save that would give two sheets one name where the stored file did not. Nothing is written. */
export class PatchNameTaken extends Error {
  constructor(name: string) {
    super(`two sheets would be named "${name}"; rename one`);
    this.name = "PatchNameTaken";
  }
}

/** Entries of `unfollowed` kept before the oldest are folded together. */
const MAX_UNFOLLOWED = 4;

/** What a retry stamps from a replaced patch: each sheet's devices (their names and colours) and nothing else. */
function forStamping(file: PatchFile): PatchFile {
  return { updatedAt: file.updatedAt, sheets: file.sheets.map((s) => ({ ...s, endpoints: [], variants: [], assignments: emptyAssignments() })) };
}

/** Two replaced patches as one, `newer` winning: a sheet, and a device on it, as the newer one has it. A sheet or device only the older has stays. */
function foldPatches(older: PatchFile, newer: PatchFile): PatchFile {
  const sheets = new Map(older.sheets.map((s) => [s.id, s]));
  for (const s of newer.sheets) {
    const was = sheets.get(s.id);
    const devices = new Map((was?.devices ?? []).map((d) => [d.id, d]));
    for (const d of s.devices) devices.set(d.id, d);
    sheets.set(s.id, { ...s, devices: [...devices.values()] });
  }
  return { updatedAt: newer.updatedAt, sheets: [...sheets.values()] };
}

/**
 * What a saved patch owes others before it is announced. `before` is the files it replaced, oldest
 * first: the one this save replaced, preceded by the ones earlier saves whose followers failed
 * replaced (a retry still stamps the devices those saves removed).
 */
type SavedHook = (before: readonly PatchFile[], after: PatchFile) => Promise<void>;

class PatchStore {
  private savedHooks: SavedHook[] = [];
  /**
   * The patch each save whose follower failed replaced, by the order the saves were stored in, until a later save's
   * followers all succeed with it in hand. Keyed per save so two saves in flight at once cannot overwrite each other's
   * entry: a success clears only the entries it was handed. Held in memory: a restart forgets it. Each is cut down to
   * what a retry stamps (forStamping), and past MAX_UNFOLLOWED the oldest are folded into one (foldPatches), so a
   * follower that keeps failing holds a bounded amount, not a patch per save.
   */
  private unfollowed = new Map<number, PatchFile>();
  /** Counts saves in the order their writes landed, to key `unfollowed`. */
  private saves = 0;
  /** The last file save() stored, for a reader that must not act on a patch older than one just saved. */
  private lastSaved: PatchFile | null = null;

  private remember(seq: number, replaced: PatchFile): void {
    this.unfollowed.set(seq, forStamping(replaced));
    while (this.unfollowed.size > MAX_UNFOLLOWED) {
      const [oldest, second] = [...this.unfollowed.keys()].sort((a, b) => a - b);
      this.unfollowed.set(second!, foldPatches(this.unfollowed.get(oldest)!, this.unfollowed.get(second!)!));
      this.unfollowed.delete(oldest!);
    }
  }

  /** Run, awaited, after every save and before patch:updated goes out. A hook that throws is said on [patch], and save() throws PatchLinksNotUpdated once the patch is stored and announced. */
  onSaved(hook: SavedHook): void {
    this.savedHooks.push(hook);
  }

  // POST /api/patch: an object with a list of sheets. A file in the shape
  // before sheets existed restores too, and migrate() reads it on load.
  private store = new DataStore<PatchFile>("patch.json", EMPTY, "config", {
    restoreCheck: checked((raw) => {
      const file = asObject(raw, "the patch");
      asArray(migrate(file as unknown as PatchFile).sheets, "the patch's sheets").forEach((sheet, i) =>
        asObject(sheet, `patch sheet ${i + 1}`),
      );
      return file;
    }),
  });

  /** What normalizePatch has left out of patch.json and said, so each is said once. */
  private said = new Set<string>();

  /**
   * The file migrated, and every sheet read by patch-shape.ts: a value the readers cannot take
   * (written by an older build, by hand or by a restore) is left out of what is answered, said on
   * [patch] once, and gone from patch.json at the next save. The editor never writes one, and
   * POST /api/patch refuses one.
   */
  private read(raw: PatchFile): PatchFile {
    const { file, dropped } = normalizePatch(migrate(raw));
    for (const what of dropped) {
      if (this.said.has(what)) continue;
      this.said.add(what);
      console.warn(`[patch] patch.json: ${scrub(what)}; it is left out`);
    }
    return file;
  }

  /** The full patch file (all sheets), migrated to the current shape. */
  async load(): Promise<PatchFile> {
    return this.read(await this.store.load());
  }

  /**
   * load(), for a reader that must not take the seed sheets for the patch: throws a StoreReadError (503)
   * while patch.json cannot be read. A damaged file set aside and nothing saved since still answers the
   * seeds here, so the editor can open and save over it; loadStrict() refuses that too.
   */
  async loadReadable(): Promise<PatchFile> {
    return this.read(await this.store.loadStrict());
  }

  /**
   * loadReadable(), for a reader that must not take the seed sheets either when a damaged file has
   * been set aside and nothing has been saved over it since (a stage plot link would read "device
   * removed" for every device).
   */
  async loadStrict(): Promise<PatchFile> {
    const file = await this.loadReadable();
    if (this.store.servingDefaultsForCorrupt) throw new StoreReadError("patch.json", null, "was damaged and set aside, and nothing has been saved since");
    return file;
  }

  /** The newer of `read` and the last file this process saved: a read made before a save is overtaken by it. On a tie
   *  the read is that save's own file, since save() stamps every file after the one it replaces. */
  newest(read: PatchFile): PatchFile {
    return this.lastSaved && stampMs(this.lastSaved.updatedAt) >= stampMs(read.updatedAt) ? this.lastSaved : read;
  }

  /**
   * Replace the whole patch file, stamping updatedAt, and broadcast it on patch:updated. With `base`, throws PatchStale
   * and writes nothing when the stored file is newer than it. Throws PatchNameTaken, writing nothing, when it would
   * repeat a sheet name the stored file does not.
   * Returns the saved file, or throws PatchLinksNotUpdated when the patch is saved and a follower failed. The broadcast is here and not in a route because every saver
   * owes it: /patch, the editor and the stage plots publisher all follow the patch on it,
   * and a view import that saved variants without one left them all on the old patch.
   */
  async save(file: PatchFile, base?: string): Promise<PatchFile> {
    return (await this.update((stored) => {
      // `base` is the updatedAt of the file the saver started from; read here, in the queue, so two saves from one base cannot both land.
      if (base !== undefined && stampMs(base) < stampMs(stored.updatedAt)) throw new PatchStale(stored.updatedAt);
      const names = sheetNameDuplicates(file, stored);
      if (names.introduced) throw new PatchNameTaken(names.introduced);
      for (const name of names.kept) {
        if (this.said.has(`name:${name}`)) continue;
        this.said.add(`name:${name}`);
        console.warn(`[patch] two or more sheets are named "${scrub(name)}"; saved as they are, rename one in the editor`);
      }
      return file;
    }))!;
  }

  /**
   * Change the patch file as save() does, from the one committed when `change` runs, inside
   * the store's queue: `change` gets a copy and returns the new file, or null for nothing to
   * write (null is returned, and nothing is stamped or broadcast).
   */
  async update(change: (file: PatchFile) => PatchFile | null): Promise<PatchFile | null> {
    let next = null as PatchFile | null;
    let before: PatchFile = EMPTY;
    let seq = 0;
    await this.store.update((prev) => {
      const file = change(this.read(prev));
      if (file === null) return prev;
      before = prev;
      seq = ++this.saves;
      // Stamped after the file it replaces, whatever the clock says: newest() orders by the stamp, and a save in the
      // same millisecond as the last, or after the clock stepped back (across a restart too, or a restore from a
      // machine whose clock ran ahead), would otherwise tie with or sort before the file it overtook.
      // Read as a load reads it, so the file stored, answered and broadcast is one every reader takes: a save may carry
      // a number where text belongs (POST /api/patch accepts it as its digits), and every open /patch page trims it.
      next = { ...this.read(file), updatedAt: new Date(Math.min(LAST_STAMP_MS, Math.max(Date.now(), stampMs(prev.updatedAt) + 1))).toISOString() };
      return next;
    });
    if (next === null) return null;
    this.lastSaved = next;
    const replaced = this.read(before);
    const taken = [...this.unfollowed.keys()].sort((a, b) => a - b);
    const handed = taken.map((k) => [k, this.unfollowed.get(k)!] as const);
    const befores = [...handed.map(([, f]) => f), replaced];
    let failed: unknown = null;
    for (const hook of this.savedHooks) {
      try {
        await hook(befores, next);
      } catch (err) {
        console.error(`[patch] a follower of the saved patch failed: ${scrubCause(errorMessage(err))}`);
        failed ??= err;
      }
    }
    // Only an entry still the one handed out: remember() may have folded a later failure into it meanwhile.
    if (failed === null) {
      for (const [k, f] of handed) if (this.unfollowed.get(k) === f) this.unfollowed.delete(k);
    } else this.remember(seq, replaced);
    broadcast("patch:updated", next);
    if (failed !== null) throw new PatchLinksNotUpdated(failed);
    return next;
  }
}

export const patchStore = new PatchStore();
