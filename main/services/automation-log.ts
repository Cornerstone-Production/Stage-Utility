// automation-log.ts — what the engine did, and what it declined to do.
//
// Suppressions are logged as loudly as fires. A suppressed rule is otherwise
// invisible, and "my rule did not run and I do not know why" is far harder to debug
// than "it ran twice".

import type { AutomationLogEntry } from "../types/automation.js";
import { broadcast } from "./broadcaster.js";
import { DataStore } from "./data-store.js";
import { hideAddresses, scrub, scrubError } from "./scrub.js";

/** Enough to cover several services; small enough to keep in memory and on disk. */
const CAP = 500;
/** Longest a rule name, caller or detail is kept: the entry count above bounds nothing if one entry can be megabytes. */
const NAME_MAX = 200;
const DETAIL_MAX = 500;

const store = new DataStore<AutomationLogEntry[]>("automation-log.json", [], "runtime");
let entries: AutomationLogEntry[] = [];
let loaded = false;
/** The save in flight from the most recent add(), if any. See whenIdle(). Never
 *  rejects — the catch below always resolves it — so nothing awaiting it needs
 *  a try/catch of its own. */
let saving: Promise<void> = Promise.resolve();

export const automationLog = {
  async init(): Promise<void> {
    // Newest first. Whatever add() recorded before the disk was read is newer than
    // what the disk holds, and replacing the list with the file's would drop it.
    // Read the list AFTER the await: spreading `entries` before it would copy the
    // list as it was when the read began and drop what add() recorded meanwhile.
    const disk = await store.load();
    entries = [...entries, ...disk].slice(0, CAP);
    loaded = true;
  },

  /**
   * Record what the engine did, and return the entry as kept. A rule name is typed
   * into an HTTP body and a detail is whatever a device said back, so each is made
   * one line, capped, and stripped of network addresses before it is stored.
   */
  add(raw: AutomationLogEntry): AutomationLogEntry {
    const entry: AutomationLogEntry = {
      ...raw,
      ruleName: scrub(raw.ruleName, NAME_MAX),
      detail: scrub(hideAddresses(raw.detail), DETAIL_MAX),
      ...(raw.caller !== undefined ? { caller: scrub(raw.caller, NAME_MAX) } : {}),
    };
    entries = [entry, ...entries].slice(0, CAP);
    broadcast("automation:log", { entries: entries.slice(0, 50) });
    // Fire-and-forget: losing the tail of the log on a hard kill is acceptable,
    // blocking a rule's dispatch on a disk write is not. NOT swallowed, though:
    // an empty catch here used to mean a disk-full or a permissions change
    // silently stopped every future entry from persisting, forever, with
    // nothing on /log ever saying so — while /automation, served from the
    // in-memory list above, kept looking completely normal. Logged rather than
    // handed back to a caller: add() is called from deep inside the engine's
    // rule dispatch, and blocking dispatch on the write is exactly what
    // "fire-and-forget" above exists to avoid.
    if (loaded) {
      saving = store.save(entries).catch((err: unknown) => {
        console.error(
          "[automation-log] could not persist automation-log.json — this entry and any " +
            "since are in memory only until a save succeeds:",
          scrubError(err),
        );
      });
    }
    return entry;
  },

  list(): AutomationLogEntry[] {
    return entries;
  },

  async clear(): Promise<void> {
    // Disk first: a save that fails throws to the caller with the log still on
    // screen, not emptied in memory and still on disk. What add() recorded while
    // the save was running is kept.
    const cleared = new Set(entries);
    await store.save([]);
    entries = entries.filter((e) => !cleared.has(e));
    broadcast("automation:log", { entries: entries.slice(0, 50) });
  },

  /**
   * Resolves once the save started by the most recent add() has settled,
   * success or failure. Never rejects.
   *
   * add() deliberately does not await its own write (see there), so a caller
   * that needs the write to have LANDED has nothing else to wait on. Without
   * this, a test tearing down its data directory the moment its assertions
   * pass could run `fs.rm(TMP, { recursive: true, force: true })` while a save
   * was still in flight: the write would recreate automation-log.json after
   * rm() had just emptied the directory, and rm's own directory removal would
   * then fail ENOTEMPTY.
   */
  whenIdle(): Promise<void> {
    return saving;
  },
};
