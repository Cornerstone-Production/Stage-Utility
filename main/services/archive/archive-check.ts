// archive-check.ts — what an archive's records may hold, checked on import and
// on export.
//
// An archive is an upload, and its records were upserted exactly as they came:
// the only gate was a truthy serviceKey. That stays the rule for anything a
// real install can hold, because a box's own backup must always restore. Two
// outcomes:
//
// - Refused, the whole archive: what would corrupt a store or break what reads
//   it. A record that is not an object, a serviceKey that is empty or not text
//   (it names the record's file), a key anywhere that reaches the prototype
//   chain, a list field (items, samples, people, item time edits) that is there
//   and is not a list.
// - Flagged: a record whose fields are not what the store keeps — a time that
//   does not parse, a number that is not finite, a sample that is not a
//   reading, an item that is null. It is written as it came, as the import
//   always did, and named in the result and on an [archive] line. A power cut
//   mid-row, the next row glued onto it, and Rebuild copying that into an
//   item's start is one way a box's own history gets there.
//
// Either way a record is written with each time that parses as toISOString
// spells it, as the routes that edit a record store one.
//
// Export runs the record checks here (and the file-count and byte caps, in
// archive-bundle.ts) and logs what it finds, so an operator reading /log hears
// about a record like that before the day they restore from it.

import { isRecord } from "../../types/is-record.js";
import type {
  BaptismSession,
  ServiceAttendance,
  ServiceSplHistory,
  ServiceTimeline,
} from "../../types/stage.js";
import { isSafeFieldName } from "../safe-key.js";

/** Where in a value it is wrong, and what it should have been. */
interface Fault {
  at: string;
  wants: string;
}

/** Null when `value` passes. `canon`, on a check that has one, is a passing
 *  value as the store keeps it, which shape() writes back into the record: the
 *  records are the archive's own parsed JSON, never a store's. */
type Check = ((value: unknown) => Fault | null) & { canon?: (v: unknown) => unknown };

/** `check`, keeping `inner`'s canon for a value that is there. */
function canonFrom(check: Check, inner: Check): Check {
  const canon = inner.canon;
  return canon ? Object.assign(check, { canon: (v: unknown) => (v == null ? v : canon(v)) }) : check;
}

const rule =
  (wants: string, test: (v: unknown) => boolean): Check =>
  (v) =>
    test(v) ? null : { at: "", wants };

const text = rule("text", (v) => typeof v === "string");
const id = rule("a nonempty string", (v) => typeof v === "string" && v.length > 0);
// Stored as toISOString spells the instant, as the routes that edit a record
// store one, so the same instant sorts and compares the same. The instant is the
// one Date.parse reads, as every reader of a stored stamp reads it: an archive
// holds stamps already stored, which the app time zone does not move.
const time: Check = Object.assign(
  rule("a time", (v) => typeof v === "string" && Number.isFinite(Date.parse(v))),
  { canon: (v: unknown) => new Date(Date.parse(v as string)).toISOString() },
);
const num = rule("a finite number", (v) => typeof v === "number" && Number.isFinite(v));
const bool = rule("true or false", (v) => typeof v === "boolean");
const yes = rule("true", (v) => v === true);

const orNull = (c: Check): Check => canonFrom((v) => (v === null ? null : c(v)), c);
/** May be absent; when present, must pass. */
const opt = (c: Check): Check => canonFrom((v) => (v === undefined ? null : c(v)), c);
const maybe = (c: Check): Check => opt(orNull(c));

function under(head: string, f: Fault): Fault {
  return { at: f.at === "" ? head : f.at.startsWith("[") ? `${head}${f.at}` : `${head}.${f.at}`, wants: f.wants };
}

/** An object whose named fields each pass, the first that does not as its
 *  fault. Fields not named are left alone. Every field is visited, past a fault
 *  too, so a flagged record still has every passing field canonicalised. */
function shape(fields: Record<string, Check>): Check {
  return (v) => {
    if (!isRecord(v)) return { at: "", wants: "an object" };
    let first: Fault | null = null;
    for (const [field, check] of Object.entries(fields)) {
      const has = Object.hasOwn(v, field);
      const f = check(has ? v[field] : undefined);
      if (f) first ??= under(field, f);
      else if (has && check.canon) v[field] = check.canon(v[field]);
    }
    return first;
  };
}

/** Every entry visited, as shape() visits every field. */
function listOf(c: Check): Check {
  return (v) => {
    if (!Array.isArray(v)) return { at: "", wants: "a list" };
    let first: Fault | null = null;
    for (let i = 0; i < v.length; i++) {
      const f = c(v[i]);
      if (f) first ??= under(`[${i}]`, f);
    }
    return first;
  };
}

/** An object of like values, named by position rather than by its keys: a
 *  key is the record's content, and a reason names only where it is. */
function mapOf(c: Check): Check {
  return (v) => {
    if (!isRecord(v)) return { at: "", wants: "an object" };
    const values = Object.values(v);
    let first: Fault | null = null;
    for (let i = 0; i < values.length; i++) {
      const f = c(values[i]);
      if (f) first ??= under(`[${i}]`, f);
    }
    return first;
  };
}

/** The first key anywhere in `v` that reaches the prototype chain, as a path. */
function unsafeKey(v: unknown, at = ""): string | null {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const f = unsafeKey(v[i], `${at}[${i}]`);
      if (f) return f;
    }
    return null;
  }
  if (!isRecord(v)) return null;
  for (const [k, child] of Object.entries(v)) {
    if (!isSafeFieldName(k)) return `${at ? `${at}.` : ""}${k}`;
    const f = unsafeKey(child, at ? `${at}.${k}` : k);
    if (f) return f;
  }
  return null;
}

/** What corrupts a store or breaks its readers, for a value whose list fields
 *  are `lists`: refused with the whole archive. */
function breaks(v: unknown, lists: readonly string[], keyed: boolean): Fault | null {
  if (!isRecord(v)) return { at: "", wants: "an object" };
  const bad = unsafeKey(v);
  if (bad) return { at: bad, wants: "a key allowed in a record" };
  if (keyed && id(v.serviceKey)) return { at: "serviceKey", wants: "a nonempty string" };
  for (const field of lists) {
    if (Object.hasOwn(v, field) && v[field] !== undefined && !Array.isArray(v[field])) return { at: field, wants: "a list" };
  }
  return null;
}

/** The fields the three keyed records share. */
const head = {
  serviceKey: id,
  serviceDate: text,
  startedAt: time,
  endedAt: maybe(time),
  serviceTypeId: maybe(text),
  serviceTypeName: maybe(text),
  planId: maybe(text),
  planTitle: maybe(text),
  seriesTitle: maybe(text),
  serviceTimeId: maybe(text),
  serviceTimeStartsAt: maybe(time),
  openingItemId: maybe(text),
};

const runTimes = { startedAt: time, endedAt: maybe(time) };

const splRecord = shape({
  ...head,
  meterId: maybe(text),
  metricKey: maybe(text),
  lastSeenLiveAt: opt(time),
  items: opt(
    listOf(
        shape({
          itemId: text,
          title: maybe(text),
          sequence: num,
          metrics: opt(mapOf(shape({ max: maybe(num), avg: maybe(num), leq: maybe(num), count: opt(num) }))),
          maxSpl: maybe(num),
          leqSpl: maybe(num),
          itemType: maybe(text),
          sampleCount: opt(num),
          endEstimated: opt(yes),
          ...runTimes,
        }),
    ),
  ),
});

const attendanceRecord = shape({
  ...head,
  serviceStartedAt: maybe(time),
  samples: opt(listOf(shape({ t: time, attendance: num, occupancy: num, phase: opt(rule('"pre" or "post"', (v) => v === "pre" || v === "post")) }))),
  attendanceBaseline: maybe(num),
  totalAttendance: maybe(num),
  peakAttendance: maybe(num),
  peakOccupancy: maybe(num),
  minOccupancy: maybe(num),
  lastAttendance: maybe(num),
  lastOccupancy: maybe(num),
  attendanceUnaligned: opt(yes),
});

const timelineRecord = shape({
  ...head,
  pacingResetAt: maybe(time),
  lastSeenLiveAt: opt(time),
  items: opt(
    listOf(
        shape({
          itemId: text,
          title: maybe(text),
          sequence: num,
          plannedLengthSec: maybe(num),
          actualDurationSec: maybe(num),
          preService: opt(bool),
          counted: opt(bool),
          countedByOperator: opt(yes),
          endEstimated: opt(yes),
          ...runTimes,
        }),
    ),
  ),
  itemTimeEdits: opt(
    listOf(shape({ itemId: text, sequence: num, startedAt: opt(time), endedAt: opt(time), editedAt: time })),
  ),
});

const baptismSession = shape({
  id,
  startedAt: time,
  finishedAt: time,
  people: listOf(shape({ testimonyMs: num, baptizeMs: num })),
  title: maybe(text),
  serviceTypeId: maybe(text),
  planId: maybe(text),
  serviceKey: maybe(text),
});

/** A key or id out of the archive, as a reason quotes it. */
function quoted(key: string): string {
  return key.length > 80 ? `${key.slice(0, 80)}…` : key;
}

function say(f: Fault): string {
  return `${f.at ? `${f.at} is not` : "it is not"} ${f.wants}`;
}

/** Why a manifest refuses the archive, or null: the refusals a record has, and
 *  nothing more. A serviceDate or dir that is not text is only ever coerced
 *  (archive-paths.ts), and an export copies a record's serviceDate here as it
 *  is, so refusing it would refuse a box's own backup. Its kind and version
 *  are checked by the caller, which names the config snapshot. */
export function manifestFault(m: Record<string, unknown>): string | null {
  const bad = unsafeKey(m);
  if (bad) return `manifest.json: ${say({ at: bad, wants: "a key allowed in a manifest" })}`;
  const f = shape({ services: listOf(shape({ serviceKey: id })) })(m);
  return f && `manifest.json: ${say(f)}`;
}

/** The three keyed store files an archive carries, each with the checks for
 *  its record and the list fields that must be lists. */
const KEYED_STORES = {
  "spl-history.json": { check: splRecord, lists: ["items"] },
  "attendance-history.json": { check: attendanceRecord, lists: ["samples"] },
  "service-timeline.json": { check: timelineRecord, lists: ["items", "itemTimeEdits"] },
} as const;

export type KeyedStoreFile = keyof typeof KEYED_STORES;

export interface KeyedStoreRecord {
  "spl-history.json": ServiceSplHistory;
  "attendance-history.json": ServiceAttendance;
  "service-timeline.json": ServiceTimeline;
}

/** A record written as it came whose fields are not what the store keeps, and
 *  the first such field. */
export interface Flagged {
  file: string;
  /** The record's serviceKey, or a session's id. */
  key: string;
  reason: string;
}

export type Checked<T> = { refuse: string } | { kept: T[]; flagged: Flagged[] };

/**
 * The records of one keyed store file (`{ services: { [key]: record } }`),
 * every one to write and those flagged, or a sentence refusing the archive
 * that names the file, the service and the field.
 */
export function keyedRecords<F extends KeyedStoreFile>(name: F, file: unknown): Checked<KeyedStoreRecord[F]> {
  if (!isRecord(file)) return { refuse: `${name}: it is not an object` };
  const services = Object.hasOwn(file, "services") ? file.services : undefined;
  if (services === undefined) return { kept: [], flagged: [] };
  if (!isRecord(services)) return { refuse: `${name}: services is not an object` };
  const { check, lists } = KEYED_STORES[name];
  const kept: KeyedStoreRecord[F][] = [];
  const flagged: Flagged[] = [];
  for (const [key, record] of Object.entries(services)) {
    if (!isSafeFieldName(key)) return { refuse: `${name}: a service is filed under a key not allowed in a record` };
    const broken = breaks(record, lists, true);
    if (broken) return { refuse: `${name}, service ${quoted(key)}: ${say(broken)}` };
    const f = check(record);
    if (f) flagged.push({ file: name, key: quoted((record as { serviceKey: string }).serviceKey), reason: say(f) });
    kept.push(record as KeyedStoreRecord[F]);
  }
  return { kept, flagged };
}

/** The finished sessions out of baptism.json, the same way. */
export function baptismSessions(file: unknown): Checked<BaptismSession> {
  if (!isRecord(file)) return { refuse: "baptism.json: it is not an object" };
  const sessions = Object.hasOwn(file, "sessions") ? file.sessions : undefined;
  if (sessions === undefined) return { kept: [], flagged: [] };
  if (!Array.isArray(sessions)) return { refuse: "baptism.json: sessions is not a list" };
  const kept: BaptismSession[] = [];
  const flagged: Flagged[] = [];
  for (let i = 0; i < sessions.length; i++) {
    const s: unknown = sessions[i];
    const name = isRecord(s) && typeof s.id === "string" && s.id ? quoted(s.id) : `#${i + 1}`;
    const broken = breaks(s, ["people"], false);
    if (broken) return { refuse: `baptism.json, session ${name}: ${say(broken)}` };
    const f = baptismSession(s);
    if (f) flagged.push({ file: "baptism.json", key: name, reason: say(f) });
    kept.push(s as BaptismSession);
  }
  return { kept, flagged };
}
