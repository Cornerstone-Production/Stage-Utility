// saved-list.ts — a list a manager holds in memory and saves whole: the OSC,
// RossTalk and wireless targets, the automation rules.
//
// A change is in memory only once it is on disk. An edit reads the whole list,
// changes it and saves it, so two edits built from one list would overwrite each
// other: edits run one at a time, each built from the list the last one left, and
// are applied only once saved. A failed edit is not applied at all.
//
// The exception is taking an entry out of service (removing it, or switching it
// off): that applies at once and stays applied if its save fails, so a full disk
// cannot keep a rule firing or a switcher reachable after the operator stopped it.
// The failure is logged and rethrown; the change rides the next save that lands,
// and until one does a restart brings the entry back. RossTalk simulate ON
// (rosstalk-manager.ts setSimulate) makes the same choice.

import { errorMessage } from "./errors.js";
import { scrub } from "./scrub.js";
import { WriteQueue } from "./write-queue.js";

/** How an entry is taken out of service. */
export type Withdrawal = "remove" | "disable";

export interface SavedListOptions<T> {
  /** The log tag, without brackets: "rosstalk". */
  tag: string;
  /** What one entry is called in a log line: "RossTalk target". */
  noun: string;
  /** The list in memory, as the app acts on it. */
  read: () => T[];
  /** Put a list in memory. */
  write: (list: T[]) => void;
  /** Save a list whole. `current` is the list in memory it replaces. */
  save: (next: readonly T[], current: readonly T[]) => Promise<void>;
  /** The entry, switched off. Only a list that withdraws by switching off needs it. */
  switchOff?: (entry: T) => T;
}

export class SavedList<T extends { id: string; name: string }> {
  private readonly queue = new WriteQueue();
  /** Entries taken out of service whose withdrawal no landed save has carried yet,
   *  each with the number it was given, so a save built before it cannot undo it. */
  private readonly withdrawn = new Map<string, { seq: number; how: Withdrawal }>();
  private seq = 0;

  constructor(private readonly opts: SavedListOptions<T>) {}

  /**
   * Build the next list from the current one, save it, then put it in memory.
   * Waits for every edit before it. `build` may throw (an unknown id, a refused
   * patch) and nothing is saved; it may return the list it was given to save
   * nothing.
   */
  edit(build: (list: readonly T[]) => readonly T[] | Promise<readonly T[]>): Promise<void> {
    // Taken when the edit is asked for, not when its turn comes: a withdrawal
    // made in between is newer than this edit even though the list it is built
    // from already shows it, and a switch-on built over a newer switch-off must
    // not clear it.
    const asked = this.seq;
    return this.queue.enqueue(async () => {
      const current = this.opts.read();
      const next = await build(current);
      if (next === current) return;
      await this.opts.save(next, current);
      // Older withdrawals are in what just landed, since every list is built
      // from memory. Newer ones are still owed, and still apply.
      for (const [id, w] of this.withdrawn) if (w.seq <= asked) this.withdrawn.delete(id);
      this.opts.write(this.applyWithdrawals(next));
    });
  }

  /**
   * Take entry `id` out of service now, then save. `build` makes the rest of the
   * edit, if there is any (the other fields of a patch that also switches it off);
   * without one the list in memory, withdrawal and all, is what is saved.
   *
   * The caller has checked the entry exists, and runs its own at-once side effects
   * (stopping a connection, telling the pages) after this returns its promise: the
   * list in memory has changed by then.
   */
  withdraw(id: string, how: Withdrawal, build?: (list: readonly T[]) => readonly T[] | Promise<readonly T[]>): Promise<void> {
    if (how === "disable" && !this.opts.switchOff) throw new Error(`${this.opts.noun}: this list cannot switch an entry off`);
    const name = this.opts.read().find((e) => e.id === id)?.name ?? id;
    const seq = ++this.seq;
    this.withdrawn.set(id, { seq, how });
    this.opts.write(this.applyWithdrawals(this.opts.read()));
    // No edit asked for before this one can clear it, so it is always still owed
    // when its turn comes: a fresh array, so the list in memory is saved.
    return this.edit((list) => (build ? build(list) : [...list])).catch((err: unknown) => {
      if (this.withdrawn.get(id)?.seq === seq) {
        const done = how === "remove" ? "removed" : "switched off";
        console.warn(
          `[${scrub(this.opts.tag)}] ${scrub(this.opts.noun)} "${scrub(name)}" is ${scrub(done)} but that was not saved, ` +
            `so it stays ${scrub(done)} until a restart, unless a later change is saved: ${scrub(errorMessage(err))}`,
        );
      }
      throw err;
    });
  }

  /**
   * Put a list read from disk in memory, once the edits before it have settled.
   * For a writer that saves the file behind the manager's back (the view importer).
   * A withdrawal no save has carried still applies.
   */
  reload(load: () => Promise<T[]>): Promise<void> {
    return this.queue.enqueue(async () => {
      this.opts.write(this.applyWithdrawals(await load()));
    });
  }

  private applyWithdrawals(list: readonly T[]): T[] {
    if (this.withdrawn.size === 0) return [...list];
    const out: T[] = [];
    for (const entry of list) {
      const w = this.withdrawn.get(entry.id);
      if (!w) out.push(entry);
      else if (w.how === "disable") out.push(this.opts.switchOff!(entry));
    }
    return out;
  }
}
