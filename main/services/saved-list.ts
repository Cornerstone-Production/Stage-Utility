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
// The failure is logged and rethrown, and the change is saved with the next
// write that lands (saveOwed); until one does, a restart brings the entry back.
// RossTalk simulate ON (rosstalk-manager.ts setSimulate) makes the same choice.

import { onAnyStoreSaved } from "./data-store.js";
import { errorMessage } from "./errors.js";
import { scrub, scrubCause } from "./scrub.js";
import { WriteQueue } from "./write-queue.js";

/** Held while a config restore lands: see pauseOwedSaves. */
let owedHeld = false;
/** Every owed save queued or out, across lists. None rejects. */
const owedInFlight = new Set<Promise<void>>();

/**
 * Hold every owed save until the function returned is called, once those already
 * out have landed. A config restore writes the list files itself, and a write
 * landing anywhere before the process exits would otherwise have a list save its
 * pre-restore entries over them (config-snapshot.ts pauseBackgroundWriters).
 */
export async function pauseOwedSaves(): Promise<() => void> {
  owedHeld = true;
  await Promise.all(owedInFlight);
  return () => {
    owedHeld = false;
  };
}

/** An edit to a list whose start never read it: refused, since saving the list in
 *  memory would replace the file with it. Declares 503, like an unreadable store. */
export class ListNotLoadedError extends Error {
  readonly status = 503;
  constructor(noun: string, file: string) {
    super(
      `the ${noun}s in ${file} did not load when the server started, so they cannot be changed until that integration starts: ` +
        `fix what /log names in ${file}, then restart (a change saved now would replace the file)`,
    );
    this.name = "ListNotLoadedError";
  }
}

/** How an entry is taken out of service. */
export type Withdrawal = "remove" | "disable";

export interface SavedListOptions<T> {
  /** The log tag, without brackets: "rosstalk". */
  tag: string;
  /** What one entry is called in a log line: "RossTalk target". */
  noun: string;
  /** The file the list is saved to, as a refusal names it. */
  file: string;
  /** The list in memory, as the app acts on it. */
  read: () => T[];
  /** Put a list in memory. */
  write: (list: T[]) => void;
  /** Save a list whole. `current` is the list in memory it replaces. */
  save: (next: readonly T[], current: readonly T[]) => Promise<void>;
  /** How an entry is switched off, and how a refused switch-off is put back: `back`
   *  gives `entry` as it is now the switch state of `was`, and nothing else of it.
   *  Only a list that withdraws by switching off needs it. */
  switching?: { off: (entry: T) => T; back: (entry: T, was: T) => T };
}

export class SavedList<T extends { id: string; name: string }> {
  private readonly queue = new WriteQueue();
  /** Entries taken out of service whose withdrawal no landed save has carried yet,
   *  each with the number it was given, so a save built before it cannot undo it. */
  private readonly withdrawn = new Map<string, { seq: number; how: Withdrawal }>();
  private seq = 0;
  /** A save of what a failed withdrawal left owed is queued or out. */
  private owedSaving = false;
  /** That save's failure has been said: a file that stays unwritable is said once
   *  until it saves, not once per write that lands elsewhere. */
  private owedFailureSaid = false;

  /** Set by loading() and cleared by loaded(): a start that threw in between left
   *  the list in memory empty, not read. See ListNotLoadedError. */
  private unread = false;

  constructor(private readonly opts: SavedListOptions<T>) {
    onAnyStoreSaved(() => this.saveOwed());
  }

  /** The manager's start is about to read the list from its store: until loaded(),
   *  every edit is refused. */
  loading(): void {
    this.unread = true;
  }

  /** The list in memory is the store's now. */
  loaded(): void {
    this.unread = false;
  }

  /** Throw ListNotLoadedError while the start never read the list: called first
   *  by an edit, so the refusal comes before an id the empty list lacks (404). */
  assertRead(): void {
    if (this.unread) throw new ListNotLoadedError(this.opts.noun, this.opts.file);
  }

  /**
   * A write landed somewhere, so the disk takes writes again: save the list in
   * memory if a withdrawal is still owed to the file. Not awaited by anyone; it
   * is queued behind the edits already out and says on the list's tag how it went.
   */
  private saveOwed(): void {
    if (this.withdrawn.size === 0 || this.owedSaving || owedHeld) return;
    this.owedSaving = true;
    let saved = false;
    const done = this.edit((list) => {
      saved = this.withdrawn.size > 0;
      return saved ? [...list] : list;
    }).then(
      () => {
        this.owedFailureSaid = false;
        if (saved) console.log(`[${scrub(this.opts.tag)}] ${scrub(this.opts.noun)}(s) taken out of service earlier are saved now`);
      },
      (err: unknown) => {
        if (this.owedFailureSaid) return;
        this.owedFailureSaid = true;
        console.warn(`[${scrub(this.opts.tag)}] ${scrub(this.opts.noun)}(s) taken out of service are still not saved: ${scrubCause(errorMessage(err))}`);
      },
    ).finally(() => {
      this.owedSaving = false;
      owedInFlight.delete(done);
    });
    owedInFlight.add(done);
  }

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
      this.assertRead();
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

  /** Run `fn` in turn with the edits: after every edit asked for before it, and
   *  before any asked for after. */
  run<R>(fn: () => Promise<R>): Promise<R> {
    return this.queue.enqueue(fn);
  }

  /**
   * Edit entry `id`, switching it off when `off`. A switch-off takes it out of
   * service whatever the row reads now (a switch-on still saving would otherwise
   * land after it and put it back): a withdrawal, with `applied` run as soon as it
   * is in memory. Any other edit, switching on included, waits for its save.
   */
  update(id: string, off: boolean, build: (list: readonly T[]) => readonly T[], applied: () => void): Promise<void> {
    if (!off) return this.edit(build);
    const saving = this.withdraw(id, "disable", build);
    applied();
    // Run again on a failure: a refused edit has put the entry back (withdraw).
    return saving.catch((err: unknown) => {
      applied();
      throw err;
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
    if (how === "disable" && !this.opts.switching) throw new Error(`${this.opts.noun}: this list cannot switch an entry off`);
    const before = this.opts.read().find((e) => e.id === id);
    const name = before?.name ?? id;
    const seq = ++this.seq;
    this.withdrawn.set(id, { seq, how });
    this.opts.write(this.applyWithdrawals(this.opts.read()));
    let refused = false;
    // No edit asked for before this one can clear it, so it is always still owed
    // when its turn comes: a fresh array, so the list in memory is saved.
    return this.edit(async (list) => {
      try {
        return build ? await build(list) : [...list];
      } catch (err) {
        refused = true;
        throw err;
      }
    }).catch((err: unknown) => {
      // `build` refused the edit (a patch the list will not take), so the
      // withdrawal is undone rather than owed. Only the switch goes back, onto the
      // entry as it is now: an edit queued ahead of this one (a rename) has landed
      // since `before` was taken, and saved the switch-off with it, which is why
      // the list is saved again. Kept, it stayed off and the next write saved it.
      if (refused && this.withdrawn.get(id)?.seq === seq) {
        this.withdrawn.delete(id);
        const back = this.opts.switching!.back;
        this.opts.write(this.applyWithdrawals(this.opts.read().map((e) => (e.id === id && before ? back(e, before) : e))));
        console.warn(`[${scrub(this.opts.tag)}] ${scrub(this.opts.noun)} "${scrub(name)}" keeps its switch as it was: the edit switching it off was refused: ${scrubCause(errorMessage(err))}`);
        this.edit((list) => [...list]).catch((saveErr: unknown) => {
          console.warn(`[${scrub(this.opts.tag)}] ${scrub(this.opts.noun)} "${scrub(name)}" has its switch back as it was, but that was not saved: ${scrubCause(errorMessage(saveErr))}`);
        });
      } else if (this.withdrawn.get(id)?.seq === seq) {
        const done = how === "remove" ? "removed" : "switched off";
        console.warn(
          `[${scrub(this.opts.tag)}] ${scrub(this.opts.noun)} "${scrub(name)}" is ${scrub(done)} but that was not saved, ` +
            `so it stays ${scrub(done)} until a restart, unless it is saved once the disk takes a write: ${scrubCause(errorMessage(err))}`,
        );
      }
      throw err;
    });
  }

  /**
   * Add each entry whose id the list does not have yet, in one edit; an entry
   * whose id is already there, or earlier in `incoming`, is kept as the list has
   * it. For the view importer, which must never overwrite what is here.
   */
  async addMissing(incoming: readonly T[]): Promise<{ added: T[]; kept: T[] }> {
    const out = { added: [] as T[], kept: [] as T[] };
    await this.edit((list) => {
      const have = new Set(list.map((e) => e.id));
      for (const e of incoming) {
        if (have.has(e.id)) out.kept.push(e);
        else {
          have.add(e.id);
          out.added.push(e);
        }
      }
      return out.added.length > 0 ? [...list, ...out.added] : list;
    });
    return out;
  }

  private applyWithdrawals(list: readonly T[]): T[] {
    if (this.withdrawn.size === 0) return [...list];
    const out: T[] = [];
    for (const entry of list) {
      const w = this.withdrawn.get(entry.id);
      if (!w) out.push(entry);
      else if (w.how === "disable") out.push(this.opts.switching!.off(entry));
    }
    return out;
  }
}
