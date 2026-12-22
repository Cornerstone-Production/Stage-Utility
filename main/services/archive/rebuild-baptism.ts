// rebuild-baptism.ts — recompute a service's baptism sessions from its raw rows.
//
// `baptism.json` is rewritable (finalize() replaces an entry, the persist is
// debounced, an unparseable file is renamed aside), so a session can be lost and
// a baptism happens once. `baptism.csv` is append-only and holds every press, so
// sessions are re-derived from it.
//
// PURE, like rebuildTimelineRecord: no disk, no store. That lets it COMPARE a
// stored record against the rows as well as replace one.
//
// ── The replay rules (read off baptism-timer-service.ts) ────────────────────
//
//  • Mode comes from the `start` row: setMode() writes no row and reset() keeps
//    the mode, so a session's first row can carry the previous session's.
//  • The last `person-complete` for an index wins (undo can re-baptise): grouped
//    completions ASSIGN baptizeMs at the index, never append.
//  • `baptisms-armed` carries a person: its segmentMs is the only place the
//    folded testimony's duration exists.
//  • Key on `baptismIndex`, never `personNumber`: that is the testimony counter
//    and freezes at the section total once baptisms arm.
//  • A per-person `testimony-end` is split by `phase`: `baptism` only BANKS the
//    testimony (baptized()); `testimony` (finish()) has already pushed a person.
//    Grouped `testimony-end` always pushes.
//  • An undo's effect follows from (mode, the phase it landed IN, whether it
//    reopens a finish), never from `detail`: the same (phase, detail) pair means
//    opposite things in the two modes. Nine (mode, phase, from) triples exist.
//  • An undo reopens a finish only as the row right after that `finish`: the idle
//    timer writes no row except for Undo, Start or Reset.
//  • Two `finish` rows make ONE session: replace by id, as addSession does.
//  • Each `finish` logs a COPY of the people: undo() does not rewrite the store.
//  • A `finish` with nobody in `people` logs nothing, as finalize() does.
//
// Everything is reconstructed exactly, `id` included: start() and finalize() pass
// their own stamp through emitRaw to the row (sample-archive.ts's recordBaptism),
// so replayed stamps are the store's own strings.

import { BAPTISM_RAW_EVENTS, baptismSessionId, type BaptismMode, type BaptismRawEvent, type BaptismPerson, type BaptismSession } from "../../types/stage.js";
import { scrub } from "../scrub.js";
import { readArchiveRows, readableStamp, rowsByTime, type ArchiveRow } from "./archive-rows.js";
import { serviceDirPath } from "./archive-paths.js";

/** One row of `baptism.csv`, as readArchiveRows hands it back. */
export type BaptismRow = ArchiveRow;

/** What the rows cannot say: which service this was and what it was called. */
export interface BaptismIdentity {
  serviceKey: string;
  title: string | null;
  serviceTypeId: string | null;
  planId: string | null;
}

/** A numeric cell of a baptism row: 0 when blank or unreadable. Exported so the
 *  lane (baptism-lane.ts) reads every row exactly as this replay does — two
 *  parses of one column are two answers about which person a row names. */
export function cellNumber(v: string | undefined): number {
  const n = Number(v ?? "");
  return Number.isFinite(n) ? n : 0;
}

const RAW_EVENTS: ReadonlySet<string> = new Set(BAPTISM_RAW_EVENTS);

/** The row's event, or null for a name this version never writes — a torn last
 *  line, say. Narrowed to BaptismRawEvent so the lane's switch is exhaustive: an
 *  event added to BAPTISM_RAW_EVENTS fails `tsc` there until the lane handles it. */
export function rawEvent(v: string | undefined): BaptismRawEvent | null {
  return v !== undefined && RAW_EVENTS.has(v) ? (v as BaptismRawEvent) : null;
}

/**
 * The presses among these rows, in time order: both walks (this replay and the
 * lane, baptism-lane.ts) read rows through here. A row whose event this version
 * never writes (a torn line, the halves of two glued together) is no press and
 * is dropped first. Left in, it sat between two presses, and each walk reads the
 * row after a press to decide what that press did: the lane opened a span for a
 * person never there when one sat between a closing boundary and its `finish`,
 * and the replay stopped reading an `undo` as reopening the `finish` before it.
 */
export function baptismPresses(rows: BaptismRow[]): BaptismRow[] {
  return rowsByTime(rows).filter((r) => rawEvent(r.event) !== null);
}

/** The session being replayed: the timer's own state, minus everything the
 *  totals do not depend on. */
interface OpenSession {
  mode: BaptismMode;
  startedAt: string;
  /** 0 for the first start in its millisecond, then 1, 2 … (see baptismSessionId). */
  ordinal: number;
  people: BaptismPerson[];
  /** per-person only: the testimony baptized() banked, awaiting its baptism. */
  pendingTestimonyMs: number | null;
  /** Where this session's last `finish` already logged it in the output, so a
   *  second `finish` replaces that entry instead of adding a second session. */
  logged: number | null;
  /** Whether the row just read was this session's `finish`. An `undo` straight
   *  after one reopens the finished session; see the header. */
  justFinished: boolean;
}

/** Counters for what a damaged file made this skip, reported as one line rather
 *  than one per row — a truncated CSV can carry thousands. */
interface Skips {
  unreadableStart: number;
  noSession: number;
  missingIndex: number;
  unknownMode: number;
  /** A session with at least one press whose rows stop: no `finish` or `reset`
   *  closed it. A failed CSV append is dropped (csv-appender logs and discards
   *  it), so the closing row can go missing though everything before it wrote.
   *  A session with no presses is not counted: `finish` logs nothing for it. */
  neverFinished: number;
  /** Rows whose event this version never writes; see baptismPresses. */
  unknownEvent: number;
}

/**
 * Replay rows into the sessions they describe.
 *
 * One session per `start`, logged by each `finish` that closes it with at least
 * one person. A `reset` abandons whatever was underway without disturbing a
 * session the same rows already logged. Rows before the first `start`, or after a
 * `reset`, belong to no session and are ignored.
 *
 * The ids match the store's exactly (the `start` and `finish` rows carry the
 * store's own stamps), so `baptismStore.addSessions` recognises a rebuilt
 * session as the one it holds rather than landing a second copy.
 */
export function rebuildBaptismSessions(rows: BaptismRow[], identity: BaptismIdentity): BaptismSession[] {
  const out: BaptismSession[] = [];
  const presses = baptismPresses(rows);
  const skips: Skips = {
    unreadableStart: 0,
    noSession: 0,
    missingIndex: 0,
    unknownMode: 0,
    neverFinished: 0,
    unknownEvent: rows.length - presses.length,
  };
  let open: OpenSession | null = null;
  // Starts seen per millisecond: a second start in the same millisecond gets an
  // ordinal, or both sessions would share one id and the store drops one.
  const startsAtMs = new Map<number, number>();

  for (const r of presses) {
    const at = r.at ?? "";

    if (r.event === "start") {
      // A session replaced by this `start` without ever reaching a `finish` is
      // counted here, not only when it is the last one.
      if (open && open.logged === null && open.people.length > 0) skips.neverFinished += 1;

      // No readable stamp, no startedAt, no id: dropped rather than logged under
      // `bap-NaN`, which every rebuild would mint again as a duplicate.
      if (readableStamp(at) === null) {
        skips.unreadableStart += 1;
        open = null;
        continue;
      }
      let mode: BaptismMode;
      if (r.mode === "per-person" || r.mode === "grouped") mode = r.mode;
      else {
        skips.unknownMode += 1;
        mode = "grouped";
      }
      const ms = Date.parse(at);
      const ordinal = startsAtMs.get(ms) ?? 0;
      startsAtMs.set(ms, ordinal + 1);
      open = { mode, startedAt: at, ordinal, people: [], pendingTestimonyMs: null, logged: null, justFinished: false };
      continue;
    }

    if (!open) {
      if (r.event !== "reset") skips.noSession += 1;
      continue;
    }

    const reopening = open.justFinished;
    open.justFinished = r.event === "finish";

    switch (r.event) {
      case "testimony-end":
        if (open.mode === "per-person" && r.phase === "baptism") {
          // baptized(): the state has already moved into the baptism phase, so
          // this only banks the testimony. The person is completed later, by
          // next() or by finish().
          open.pendingTestimonyMs = cellNumber(r.segmentMs);
        } else {
          // Grouped next()/finish(), and per-person finish() closing a testimony
          // that never reached a baptism — all three had already pushed a person
          // when they emitted, with baptizeMs still 0.
          open.people.push({ testimonyMs: cellNumber(r.segmentMs), baptizeMs: 0 });
        }
        break;

      case "baptisms-armed":
        // startBaptisms() folds the running testimony into `people` and carries
        // its duration here. Nowhere else holds it.
        open.people.push({ testimonyMs: cellNumber(r.segmentMs), baptizeMs: 0 });
        break;

      case "person-complete":
        if (open.mode === "per-person") {
          open.people.push({ testimonyMs: open.pendingTestimonyMs ?? 0, baptizeMs: cellNumber(r.segmentMs) });
          // Cleared so a lost testimony-end reads 0, not the previous person's
          // testimony.
          open.pendingTestimonyMs = null;
        } else {
          // ASSIGN, never append: a re-baptised index has two rows and the last
          // one wins.
          const person = open.people[cellNumber(r.baptismIndex)];
          if (person) person.baptizeMs = cellNumber(r.segmentMs);
          else skips.missingIndex += 1;
        }
        break;

      case "undo":
        // `phase` is where the undo LANDED. Together with the mode, and whether
        // it reopens a finish, that is the whole rule; see the header for why
        // `detail` is not consulted.
        if (open.mode === "per-person") {
          if (r.phase === "testimony") {
            // Reopening a Finish pressed mid-testimony: finish() pushed that
            // testimony as a person, and the undo takes it back into the
            // running clock. Otherwise this is baptized() taken back, which
            // pops nobody.
            if (reopening) open.people.pop();
            // Cleared so a lost testimony-end reads 0, not the previous person's
            // testimony.
            open.pendingTestimonyMs = null;
          } else {
            // Stepped back into the person just completed (from the next
            // testimony, or from a finished session). Their testimony becomes
            // the pending one again.
            open.pendingTestimonyMs = open.people.pop()?.testimonyMs ?? null;
          }
        } else if (r.phase === "testimony") {
          // Back into the testimony section: pop the completed testimony, or
          // the person startBaptisms() folded in. Left in place, a re-arm folds
          // the same person a SECOND time and a one-person service finishes as
          // two — the headline number of the whole feature.
          open.people.pop();
        } else {
          // Still in the baptism section (or reopening a finished one): the
          // person at the row's index is un-baptized, not removed.
          const person = open.people[cellNumber(r.baptismIndex)];
          if (person) person.baptizeMs = 0;
          else skips.missingIndex += 1;
        }
        break;

      case "finish": {
        // finalize() logs nothing for an empty session, and leaves any session
        // it already logged alone.
        if (open.people.length === 0) break;
        const session: BaptismSession = {
          id: baptismSessionId(open.startedAt, open.ordinal),
          startedAt: open.startedAt,
          // As the row has it, even unreadable: planBaptismRebuild (history-edit.ts)
          // counts such a session `invalid` and neither adds it nor lets it
          // change a stored one. A finish time put in its place would be added.
          finishedAt: at,
          // A COPY: a later undo must not reach back into a session this row
          // already logged, because undo() does not rewrite the store either.
          people: open.people.map((p) => ({ ...p })),
          title: identity.title,
          serviceTypeId: identity.serviceTypeId,
          planId: identity.planId,
          serviceKey: identity.serviceKey,
        };
        if (open.logged != null) out[open.logged] = session;
        else {
          open.logged = out.length;
          out.push(session);
        }
        break;
      }

      case "reset":
        open = null;
        break;

      default:
        // baptisms-start, pause and resume carry no session content. They are in
        // the file because the operator's timeline is drawn from it.
        break;
    }
  }

  // Still open when the rows run out with something a `finish` would have
  // logged: the closing row is missing (a closed archive has no live session).
  if (open && open.logged === null && open.people.length > 0) skips.neverFinished += 1;

  const notes: string[] = [];
  if (skips.unreadableStart) notes.push(`${skips.unreadableStart} session(s) whose start row had an unreadable timestamp`);
  if (skips.noSession) notes.push(`${skips.noSession} row(s) belonging to no started session`);
  if (skips.missingIndex) notes.push(`${skips.missingIndex} row(s) naming a baptismIndex with nobody at it`);
  if (skips.unknownMode) notes.push(`${skips.unknownMode} start row(s) with an unreadable mode, replayed as grouped`);
  if (skips.unknownEvent) notes.push(`${skips.unknownEvent} row(s) with an event this version does not write`);
  if (skips.neverFinished) notes.push(`${skips.neverFinished} session(s) with presses recorded but no finish row to close them`);
  if (notes.length > 0) {
    // serviceKey arrives verbatim in an HTTP body: scrubbed, or a newline in it
    // forges a `/log` entry. The notes are scrubbed too, so the barrier is at the
    // logger.
    console.warn(`[baptism-replay] ${scrub(identity.serviceKey)}: skipped ${scrub(notes.join("; "))}`);
  }
  return out;
}

/**
 * The rows for one service, or null when it has no baptism archive.
 *
 * `readArchiveRows`'s contract: null is no file, `[]` a header and no rows.
 * `rebuildSplItems` collapses the two; this keeps them apart so "never recorded"
 * leaves a stored record alone without calling "recorded nothing" damage.
 */
export async function readBaptismRows(serviceKey: string, serviceDate: string): Promise<BaptismRow[] | null> {
  return readArchiveRows(serviceDirPath(serviceKey, serviceDate), "baptism");
}
