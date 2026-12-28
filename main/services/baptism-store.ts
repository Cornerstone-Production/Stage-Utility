// baptism-store.ts — Persists the baptism timer: the in-progress session state
// (so a mid-service restart resumes the running clock) plus a log of finished
// sessions for later review. Backed by the generic DataStore (baptism.json).

import type { BaptismSession, BaptismState } from "../types/stage.js";
import { DataStore } from "./data-store.js";

interface BaptismFile {
  current: BaptismState | null;
  sessions: BaptismSession[];
}

/**
 * Bounds file growth, not retention: a cap reachable in normal use deletes history.
 * Exported so history-edit's log line names the same number.
 */
export const MAX_SESSIONS = 2000;

class BaptismStore {
  private store = new DataStore<BaptismFile>("baptism.json", { current: null, sessions: [] }, "runtime");

  /** The in-progress session state persisted before a restart (or null). */
  async loadCurrent(): Promise<BaptismState | null> {
    return (await this.store.load()).current;
  }

  /**
   * Settles writes already queued: finalize() broadcasts before addSession lands, and a
   * reload on that push must not read a session short. `f => f` writes nothing.
   */
  async flush(): Promise<void> {
    await this.store.update((f) => f);
  }

  /** The duplicate count listSessions last logged — see its doc comment. */
  private loggedDuplicateIds = 0;

  /** Why a save here is refused, or null: see DataStore.refusingSaves. For a
   *  caller that must know before it writes anything else. */
  refusingSaves(): Error | null {
    return this.store.refusingSaves();
  }

  /**
   * Finished sessions, newest first, one row per id, later finishedAt wins: v1.23.0 files
   * hold duplicate ids; fixed on read, the file is never rewritten. Logged once per distinct count.
   */
  async listSessions(): Promise<BaptismSession[]> {
    return this.distinctSessions(await this.store.load());
  }

  /** listSessions(), for a caller that must not answer from nothing: throws the
   *  StoreReadError instead while baptism.json could not be read. */
  async listSessionsStrict(): Promise<BaptismSession[]> {
    return this.distinctSessions(await this.store.loadStrict());
  }

  private distinctSessions(file: BaptismFile): BaptismSession[] {
    const byId = new Map<string, BaptismSession>();
    let duplicateIds = 0;
    for (const s of file.sessions) {
      const existing = byId.get(s.id);
      if (!existing) {
        byId.set(s.id, s);
        continue;
      }
      duplicateIds += 1;
      if (Date.parse(s.finishedAt) > Date.parse(existing.finishedAt)) byId.set(s.id, s);
    }
    if (duplicateIds > 0 && duplicateIds !== this.loggedDuplicateIds) {
      this.loggedDuplicateIds = duplicateIds;
      console.warn(
        `[baptism] ${duplicateIds} session id(s) stored more than once — keeping the later finish of each ` +
          "(the file on disk is unchanged)",
      );
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  async saveCurrent(state: BaptismState | null): Promise<void> {
    await this.store.update((file) => ({ ...file, current: state }));
  }

  /**
   * Replaces by id (finish, undo, finish reuses the id), keeping position. A new session is
   * capped at max(MAX_SESSIONS, current size), so a restore over the cap is not cut back in one Finish.
   */
  async addSession(session: BaptismSession): Promise<void> {
    await this.store.update((file) => {
      const at = file.sessions.findIndex((s) => s.id === session.id);
      if (at >= 0) {
        const sessions = file.sessions.slice();
        sessions[at] = session;
        return { ...file, sessions };
      }
      const merged = [session, ...file.sessions];
      const cap = Math.max(MAX_SESSIONS, file.sessions.length);
      const sessions = merged.slice(0, cap);
      const evicted = merged.length - sessions.length;
      if (evicted > 0) {
        console.log(`[baptism] a live append evicted ${evicted} session(s) to stay at the cap`);
      }
      return { ...file, sessions };
    });
  }

  /** Restore merge: uncapped, existing ids win, so re-import is idempotent and never evicts the operator's history.
   *  Answers how many were added; `onAdded` is handed those sessions, as the write found them. */
  async addSessions(sessions: BaptismSession[], onAdded?: (added: BaptismSession[]) => void): Promise<number> {
    if (sessions.length === 0) return 0;
    let added: BaptismSession[] = [];
    await this.store.update((file) => {
      const have = new Set(file.sessions.map((s) => s.id));
      const fresh = sessions.filter((s) => !have.has(s.id));
      added = fresh;
      const merged = [...fresh, ...file.sessions].sort((a, b) =>
        (b.startedAt ?? "").localeCompare(a.startedAt ?? ""),
      );
      return { ...file, sessions: merged };
    });
    onAdded?.(added);
    return added.length;
  }

  /**
   * One write: each session replaces the stored one with its id or is appended. Never evicts:
   * appends past MAX_SESSIONS are counted in `full`. Ids and `full` are counted at write time
   * (the store can change after planning). Duplicate ids in the input throw. An unchanged
   * session keeps its stored object, so no write happens (DataStore.update's reference check).
   */
  async mergeRebuilt(
    sessions: BaptismSession[],
  ): Promise<{ added: number; addedIds: ReadonlySet<string>; updated: number; updatedIds: ReadonlySet<string>; full: number }> {
    if (sessions.length === 0) return { added: 0, addedIds: new Set(), updated: 0, updatedIds: new Set(), full: 0 };
    const seen = new Set<string>();
    for (const s of sessions) {
      if (seen.has(s.id)) {
        throw new Error(`mergeRebuilt received two sessions sharing id "${s.id}" — refusing rather than silently keeping one`);
      }
      seen.add(s.id);
    }

    let addedIds = new Set<string>();
    let updatedIds = new Set<string>();
    let full = 0;
    await this.store.update((file) => {
      let changed = false;
      const incoming = new Map(sessions.map((s) => [s.id, s]));
      const updated = new Set<string>();
      const next = file.sessions.map((existing) => {
        const repl = incoming.get(existing.id);
        if (!repl) return existing;
        incoming.delete(existing.id);
        if (repl.finishedAt === existing.finishedAt && JSON.stringify(repl.people) === JSON.stringify(existing.people)) {
          return existing; // matched, but nothing about it actually differs — no write needed for this one
        }
        changed = true;
        updated.add(existing.id);
        return repl;
      });
      updatedIds = updated;
      // Left in `incoming` are the new sessions; next.length is the store size, so this is the room under the cap.
      const toAdd = [...incoming.values()];
      const room = Math.max(0, MAX_SESSIONS - next.length);
      const writable = toAdd.slice(0, room);
      addedIds = new Set(writable.map((s) => s.id));
      full = toAdd.length - writable.length;
      for (const s of writable) {
        changed = true;
        next.push(s);
      }
      if (!changed) return file;
      // addSession evicts from the tail; keep newest-first.
      next.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
      return { ...file, sessions: next };
    });
    return { added: addedIds.size, addedIds, updated: updatedIds.size, updatedIds, full };
  }

  async deleteSession(id: string): Promise<boolean> {
    let existed = false;
    await this.store.update((file) => {
      existed = file.sessions.some((s) => s.id === id);
      // The draft itself when there is nothing to delete: update() skips the write only for that.
      return existed ? { ...file, sessions: file.sessions.filter((s) => s.id !== id) } : file;
    });
    return existed;
  }

  /**
   * Sessions live in one flat list keyed by serviceKey, so a history merge must move them itself or the
   * target's lane reads empty. Returns moved ids so the caller logs/broadcasts only on change.
   */
  async rekeyServiceKey(from: string, to: string): Promise<Set<string>> {
    const movedIds = new Set<string>();
    if (!from || !to || from === to) return movedIds;
    await this.store.update((file) => {
      let changed = false;
      const sessions = file.sessions.map((s) => {
        if (s.serviceKey !== from) return s;
        changed = true;
        movedIds.add(s.id);
        return { ...s, serviceKey: to };
      });
      if (!changed) return file;
      return { ...file, sessions };
    });
    return movedIds;
  }
}

export const baptismStore = new BaptismStore();
