// person-directory.ts — Planning Center people a by-person slot names but the
// plan's roster does not have.
//
// A by-person slot shows its person whether or not they are scheduled; when the
// roster lacks them, name and photo are read from Planning Center by ID and kept
// here. Resolution runs on every broadcast, so asking is a map lookup, and:
//
//  - one read in flight per ID;
//  - a failed read is retried no sooner than RETRY_MS later, logged once per attempt;
//  - a 404 is remembered until the directory is reset (new credentials) or restart.
//
// Best-effort display cache: a failure is logged and retried, not thrown.

import { scrub, scrubCause } from "./scrub.js";
import type { PersonCardDTO } from "../types/stage.js";
import { errorMessage } from "./errors.js";

export const RETRY_MS = 10 * 60_000;

export class PersonDirectory {
  private readonly known = new Map<string, PersonCardDTO>();
  /** Those of `known` saved before a restart: shown, and still read. */
  private readonly saved = new Set<string>();
  private readonly missing = new Set<string>();
  private readonly failedAt = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private generation = 0;

  constructor(
    /** Reads one person; null for "no such person". Throws on failure. Null
     *  itself when there are no PCO credentials, so nothing is fetched. */
    private readonly read: () => ((id: string) => Promise<PersonCardDTO | null>) | null,
    /** Called when a read lands with a person, so slots re-resolve. */
    private readonly onLanded: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** What has been read. Resolution looks names up here. */
  get people(): ReadonlyMap<string, PersonCardDTO> {
    return this.known;
  }

  /** Show these, saved before a restart, until each is read. */
  restore(people: ReadonlyMap<string, PersonCardDTO>): void {
    for (const [id, card] of people) {
      this.known.set(id, card);
      this.saved.add(id);
    }
  }

  /** Make sure each of these normalised IDs is read, unless it is already known,
   *  in flight, known missing, or inside its retry window. */
  want(ids: Iterable<string>): void {
    const read = this.read();
    if (!read) return;
    for (const id of ids) {
      if ((this.known.has(id) && !this.saved.has(id)) || this.missing.has(id) || this.inflight.has(id)) continue;
      const failed = this.failedAt.get(id);
      if (failed !== undefined && this.now() - failed < RETRY_MS) continue;
      this.fetch(id, read);
    }
  }

  /** Forget everything: the credentials changed, so every answer may differ. */
  reset(): void {
    this.generation++;
    this.known.clear();
    this.saved.clear();
    this.missing.clear();
    this.failedAt.clear();
    this.inflight.clear();
  }

  private fetch(id: string, read: (id: string) => Promise<PersonCardDTO | null>): void {
    const generation = this.generation;
    this.inflight.add(id);
    read(id).then(
      (card) => {
        if (generation !== this.generation) return;
        this.inflight.delete(id);
        this.failedAt.delete(id);
        const wasSaved = this.saved.delete(id);
        if (card) {
          this.known.set(id, card);
          this.onLanded();
        } else {
          this.missing.add(id);
          this.known.delete(id);
          if (wasSaved) this.onLanded();
          console.warn(`[pco] no Planning Center person ${scrub(id)}; a slot linked to that ID stays empty`);
        }
      },
      (err: unknown) => {
        if (generation !== this.generation) return;
        this.inflight.delete(id);
        this.failedAt.set(id, this.now());
        console.warn(
          `[pco] could not read Planning Center person ${scrub(id)}; retrying in ${scrub(RETRY_MS / 60_000)} min: ${scrubCause(errorMessage(err))}`,
        );
      },
    );
  }
}
