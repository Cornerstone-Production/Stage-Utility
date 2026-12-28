// What an operator typed into a notes or checklist object on a console.
//
// Classified "config", not "runtime". These hold the operator's own work — the
// pre-service checklist someone built over a season, the note left for the next
// volunteer — and losing them to a reinstall because they read as "just runtime
// state" would be exactly the kind of quiet data loss this repository has a rule
// against. Being "config" is also what puts them in every backup: the allowlist
// is derived from this classification rather than hand-maintained, so declaring
// it here is the whole of the job.
//
// Keyed by LAYOUT OBJECT id, not by view: an object keeps its content when the
// view is renamed or its layout rearranged, and a duplicated view gets fresh ids
// and therefore fresh (empty) content rather than silently sharing text with the
// original.

import { DataStore } from "./data-store.js";
import { isWireKey } from "./field-rules.js";
import { asObject, checked, restoredAround, restoredEntry } from "./restore-check.js";
import { readNotes, type NotesContent } from "../types/notes.js";

export type { ChecklistItem, NotesContent } from "../types/notes.js";

/** objectId → what is in it. */
type NotesFile = Record<string, NotesContent>;

/**
 * Layout object ids as this app generates them.
 *
 * The id is chosen by the CLIENT — it comes from the layout, which arrives over
 * HTTP — and it is used as a property name. Without this, posting an objectId of
 * "__proto__" writes through to Object.prototype and every plain object in the
 * process gains a `text` field. That is prototype pollution, and it is a real
 * remote vector rather than a theoretical one: the notes route accepts any
 * string.
 *
 * Ids are generated as short slugs, so an allowlist is both correct and cheap;
 * anything else is rejected rather than sanitised, because a "cleaned" id would
 * silently write to the wrong key.
 */
function assertSafeObjectId(objectId: string): void {
  if (!isWireKey(objectId)) throw new Error(`notes: refusing an unsafe object id "${(objectId as string).slice(0, 32)}"`);
}

/**
 * POST /api/notes' rules, restored around rather than refused: an object id
 * assertSafeObjectId would refuse leaves its entry out, and content readNotes
 * cannot take whole keeps only what it can, each on one [config-snapshot] line.
 * Only a file that is not an object is refused.
 */
const restoreCheck = checked((raw) => {
  const out = new Map<string, NotesContent>();
  for (const [objectId, content] of Object.entries(asObject(raw, "the notes"))) {
    if (!isWireKey(objectId)) {
      restoredAround("notes", "a notes entry's object id", objectId, "not an object id; the entry left out");
      continue;
    }
    const read = readNotes(content);
    if (read.dropped.length > 0) restoredEntry("notes", `the notes for ${objectId}`, `${read.dropped.join(" and ")} not readable; dropped, the rest kept`);
    out.set(objectId, read.dropped.length > 0 ? read.content : (content as NotesContent));
  }
  return Object.fromEntries(out);
});

const store = new DataStore<NotesFile>("notes.json", {}, "config", { restoreCheck });

/**
 * A MAP, not an object.
 *
 * The key comes from the client, and a Map has no prototype-key semantics at
 * all: map.set("__proto__", x) stores an ordinary entry and reaches nothing.
 * That removes the whole class of remote property injection rather than
 * defending against one instance of it — the earlier null-prototype object was
 * safe in practice but still wrote to a computed property name, which is both
 * harder to prove and harder to read.
 *
 * The validation above is kept anyway: it rejects nonsense ids at the door, so
 * a typo cannot silently create an entry nothing will ever read.
 */
let cache = new Map<string, NotesContent>();
let loaded = false;

/** Map -> plain object for the JSON file. Object.fromEntries defines
 *  properties rather than assigning them, so it cannot trigger a setter. */
function toFile(map: ReadonlyMap<string, NotesContent>): NotesFile {
  return Object.fromEntries(map) as NotesFile;
}

export const notesStore = {
  /**
   * Read the file into memory, once. A second call does nothing: from here on
   * the cache is kept by set() and forget() from what their writes committed,
   * and a reader that wants a save still in the write queue asks current().
   */
  async init(): Promise<void> {
    if (loaded) return;
    cache = new Map(Object.entries(await store.load()));
    loaded = true;
  },

  /** Everything, once every save queued before this call has landed: for an
   *  export, which must carry a note whose save is still being written. */
  async current(): Promise<NotesFile> {
    return store.update((file) => file);
  },

  /** Everything, for the state broadcast. */
  all(): NotesFile {
    return toFile(cache);
  },

  get(objectId: string): NotesContent {
    return cache.get(objectId) ?? {};
  },

  /**
   * Replace one object's content.
   *
   * Awaited, and the write is NOT fire-and-forget: this is the operator's typing,
   * and "it looked saved until the next restart" is the failure this repository
   * has already had with a config write. The caller gets the rejection.
   */
  async set(objectId: string, content: NotesContent): Promise<void> {
    assertSafeObjectId(objectId);
    if (!loaded) await notesStore.init();
    const file = await store.update((current) => toFile(new Map(Object.entries(current)).set(objectId, content)));
    cache = new Map(Object.entries(file));
  },

  /** Forget an object's content — called when the object itself is deleted, so
   *  notes.json does not accumulate orphans for every object ever created. */
  async forget(objectIds: readonly string[]): Promise<void> {
    if (!loaded) await notesStore.init();
    const file = await store.update((current) => {
      const next = new Map(Object.entries(current));
      let changed = false;
      for (const id of objectIds) {
        if (next.delete(id)) changed = true;
      }
      return changed ? toFile(next) : current;
    });
    cache = new Map(Object.entries(file));
  },
};
