// last-roster.ts — the names the slots last showed, so a restart can show them while
// Planning Center is read again. A picture, not news: StageController says when it may
// be shown (restoreRoster), and nothing but a slot reads it.
//
// Runtime, so no backup carries it: it is people's names, true of one plan on one day.

import { DataStore } from "./data-store.js";
import type { PersonCardDTO, PrepTags, TeamMemberDTO } from "../types/pco.js";
import { isRecord } from "../types/is-record.js";
import { scrub } from "./scrub.js";

export interface LastRoster {
  serviceTypeId: string;
  planId: string;
  sortDate: string;
  /** The Planning Center App ID it was read with. */
  appId: string;
  readAt: string;
  /** `notes` holds no note: only what tells apart the prefixes the slots match on (notesForPins). */
  members: TeamMemberDTO[];
  prep: ({ personId: string } & PrepTags)[];
  /** The people by-person slots name who are not on the team. */
  people: ({ personId: string } & PersonCardDTO)[];
}

const FILE = "last-roster.json";
/** Ten times the team one read returns, and longer than any photo address. */
export const MAX_ROWS = 1000;
export const MAX_TEXT = 2048;

const text = (v: unknown): boolean => typeof v === "string" && v.length <= MAX_TEXT;
const textOrNull = (v: unknown): boolean => v === null || text(v);
const rows = (v: unknown, fields: Record<string, (v: unknown) => boolean>): boolean =>
  Array.isArray(v) && v.length <= MAX_ROWS && v.every((row) => isRecord(row) && Object.entries(fields).every(([name, ok]) => ok(row[name])));

function isLastRoster(v: unknown): v is LastRoster {
  return (
    isRecord(v) &&
    [v.serviceTypeId, v.planId, v.appId].every(text) &&
    [v.sortDate, v.readAt].every((at) => text(at) && Number.isFinite(Date.parse(at as string))) &&
    rows(v.members, { id: text, name: text, personId: textOrNull, photoUrl: textOrNull, teamPositionName: textOrNull, teamName: textOrNull, status: text, notes: textOrNull }) &&
    rows(v.prep, { personId: text, capsule: textOrNull, ownIems: (own) => typeof own === "boolean" }) &&
    rows(v.people, { personId: text, name: text, photoUrl: textOrNull })
  );
}

/** null: nothing saved, or forgotten. */
const store = new DataStore<unknown>(FILE, null, "runtime");

const content = (v: unknown): string => JSON.stringify({ ...(v as LastRoster), readAt: null });

export const lastRoster = {
  /** What was saved, or null when nothing was or it cannot be used, which is said. */
  async load(): Promise<LastRoster | null> {
    const saved = await store.load();
    if (saved === null || isLastRoster(saved)) return saved;
    console.warn(`[last-roster] ${scrub(FILE)} is not as this server writes it, so the names wait for Planning Center`);
    return null;
  },

  /** Save `next`, unless it says what the file already does. */
  async keep(next: LastRoster): Promise<void> {
    if (!isLastRoster(next)) throw new Error(`the team is past what is saved (${MAX_ROWS} people, ${MAX_TEXT} characters a field)`);
    await store.update((saved) => (saved !== null && content(saved) === content(next) ? saved : next));
  },

  async forget(): Promise<void> {
    await store.update(() => null);
  },
};
