// archive-check.ts — the shape every record in an uploaded archive must have
// before an import writes any of it.
//
// An archive is an upload, and its records were upserted exactly as they came:
// the only gate was a truthy serviceKey. A record with samples that were not a
// list, or a time that would not parse, landed in the operator's history and
// broke whatever read it next. Each check here is the fields that store's readers
// rely on: keys and ids are nonempty strings, times parse, lists are lists,
// numbers are finite. A field added to a record after it first shipped is
// optional here too, so an archive from an older install still imports.

import { isRecord } from "../../types/is-record.js";
import type {
  BaptismSession,
  ServiceAttendance,
  ServiceSplHistory,
  ServiceTimeline,
} from "../../types/stage.js";

/** Where in a value it is wrong, and what it should have been. */
interface Fault {
  at: string;
  wants: string;
}

/** Null when `value` passes. */
type Check = (value: unknown) => Fault | null;

const rule =
  (wants: string, test: (v: unknown) => boolean): Check =>
  (v) =>
    test(v) ? null : { at: "", wants };

const text = rule("text", (v) => typeof v === "string");
const id = rule("a nonempty string", (v) => typeof v === "string" && v.length > 0);
const time = rule("a time", (v) => typeof v === "string" && Number.isFinite(Date.parse(v)));
const day = rule("a YYYY-MM-DD date", (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v));
const num = rule("a finite number", (v) => typeof v === "number" && Number.isFinite(v));
const bool = rule("true or false", (v) => typeof v === "boolean");
const yes = rule("true", (v) => v === true);
const phase = rule('"pre" or "post"', (v) => v === "pre" || v === "post");

const orNull =
  (c: Check): Check =>
  (v) =>
    v === null ? null : c(v);
/** May be absent; when present, must pass. */
const opt =
  (c: Check): Check =>
  (v) =>
    v === undefined ? null : c(v);
const maybe = (c: Check): Check => opt(orNull(c));

function under(head: string, f: Fault): Fault {
  return { at: f.at === "" ? head : f.at.startsWith("[") ? `${head}${f.at}` : `${head}.${f.at}`, wants: f.wants };
}

/** An object whose named fields each pass. Fields not named are left alone. */
function shape(fields: Record<string, Check>): Check {
  return (v) => {
    if (!isRecord(v)) return { at: "", wants: "an object" };
    for (const [field, check] of Object.entries(fields)) {
      const f = check(Object.hasOwn(v, field) ? v[field] : undefined);
      if (f) return under(field, f);
    }
    return null;
  };
}

function listOf(c: Check): Check {
  return (v) => {
    if (!Array.isArray(v)) return { at: "", wants: "a list" };
    for (let i = 0; i < v.length; i++) {
      const f = c(v[i]);
      if (f) return under(`[${i}]`, f);
    }
    return null;
  };
}

/** An object of like values, named by position rather than by its keys: a
 *  key is the record's content, and a refusal names only where it is. */
function mapOf(c: Check): Check {
  return (v) => {
    if (!isRecord(v)) return { at: "", wants: "an object" };
    const values = Object.values(v);
    for (let i = 0; i < values.length; i++) {
      const f = c(values[i]);
      if (f) return under(`[${i}]`, f);
    }
    return null;
  };
}

/** The fields the three keyed records share. */
const head = {
  serviceKey: id,
  serviceDate: day,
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

const splRecord = shape({
  ...head,
  meterId: maybe(text),
  metricKey: maybe(text),
  items: listOf(
    shape({
      itemId: text,
      title: maybe(text),
      sequence: num,
      metrics: opt(mapOf(shape({ max: maybe(num), avg: maybe(num), leq: maybe(num), count: opt(num) }))),
      maxSpl: maybe(num),
      leqSpl: maybe(num),
      itemType: maybe(text),
      sampleCount: opt(num),
      startedAt: time,
      endedAt: maybe(time),
    }),
  ),
});

const attendanceRecord = shape({
  ...head,
  serviceStartedAt: maybe(time),
  samples: listOf(shape({ t: time, attendance: num, occupancy: num, phase: opt(phase) })),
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
  items: listOf(
    shape({
      itemId: text,
      title: maybe(text),
      sequence: num,
      plannedLengthSec: maybe(num),
      startedAt: time,
      endedAt: maybe(time),
      actualDurationSec: maybe(num),
      preService: opt(bool),
      counted: opt(bool),
      countedByOperator: opt(yes),
    }),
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

const manifestServices = listOf(
  shape({ serviceKey: id, serviceDate: day, label: maybe(text), dir: maybe(text) }),
);

/** A key or id out of the archive, as a refusal quotes it. */
function quoted(key: string): string {
  return key.length > 80 ? `${key.slice(0, 80)}…` : key;
}

function say(where: string, f: Fault): string {
  return `${where}: ${f.at ? `${f.at} is not` : "it is not"} ${f.wants}`;
}

/** What is wrong with a manifest's version and service list, or null. Its kind
 *  is checked by the caller, which names the config snapshot. */
export function manifestFault(m: Record<string, unknown>): string | null {
  const f = shape({ version: num, services: manifestServices })(m);
  return f && say("manifest.json", f);
}

/** The three keyed store files an archive carries, and the record each holds. */
export const KEYED_STORES = {
  "spl-history.json": splRecord,
  "attendance-history.json": attendanceRecord,
  "service-timeline.json": timelineRecord,
} as const;

export type KeyedStoreFile = keyof typeof KEYED_STORES;

export interface KeyedStoreRecord {
  "spl-history.json": ServiceSplHistory;
  "attendance-history.json": ServiceAttendance;
  "service-timeline.json": ServiceTimeline;
}

/**
 * The records out of one keyed store file (`{ services: { [key]: record } }`),
 * or a sentence naming the first that is wrong: the file, the service, the field.
 */
export function keyedRecords<F extends KeyedStoreFile>(
  name: F,
  file: unknown,
): { records: KeyedStoreRecord[F][] } | { fault: string } {
  if (!isRecord(file)) return { fault: `${name}: it is not an object` };
  const services = Object.hasOwn(file, "services") ? file.services : undefined;
  if (services === undefined) return { records: [] };
  if (!isRecord(services)) return { fault: `${name}: services is not an object` };
  const check = KEYED_STORES[name];
  for (const [key, record] of Object.entries(services)) {
    const f = check(record);
    if (f) return { fault: say(`${name}, service ${quoted(key)}`, f) };
  }
  return { records: Object.values(services) as KeyedStoreRecord[F][] };
}

/** The finished sessions out of baptism.json, or a sentence naming the first wrong one. */
export function baptismSessions(file: unknown): { sessions: BaptismSession[] } | { fault: string } {
  if (!isRecord(file)) return { fault: "baptism.json: it is not an object" };
  const sessions = Object.hasOwn(file, "sessions") ? file.sessions : undefined;
  if (sessions === undefined) return { sessions: [] };
  if (!Array.isArray(sessions)) return { fault: "baptism.json: sessions is not a list" };
  for (let i = 0; i < sessions.length; i++) {
    const f = baptismSession(sessions[i]);
    if (f) {
      const s = sessions[i] as { id?: unknown };
      return { fault: say(`baptism.json, session ${typeof s?.id === "string" && s.id ? quoted(s.id) : `#${i + 1}`}`, f) };
    }
  }
  return { sessions: sessions as BaptismSession[] };
}
