// Bucket PCO events on the server in the app time zone so all-day and evening events land on the right day.
// The grid carries that zone so the renderer can format event times in it.

import { pad2 } from "./duration-format.js";
import type { CalendarDay, CalendarEventDTO, CalendarGrid } from "../types/calendar.js";
import {
  addDays,
  appTimeZone,
  startOfZonedDay,
  zonedDateKey,
  zonedParts,
  type TimeZone,
  type ZonedParts,
} from "./app-timezone.js";

/**
 * Six weeks, always.
 *
 * A grid that shrinks to five rows for February and grows back for March makes
 * every square change height between months, which on a wall display reads as
 * the page reloading. The cost is up to eleven squares of adjacent month.
 */
const DAYS_IN_GRID = 42;

/** Written out rather than formatted, so the label does not depend on the
 *  server's LOCALE. The zone comes from Intl either way, so this is about which
 *  language the month is named in, not about ICU being present at all. */
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * The anchor's instant, or a throw.
 *
 * A bare "2026-08-10" would parse as UTC midnight, which is the previous evening
 * in any western zone, so a grid anchored on the first of a month would silently
 * render the month before. Refusing it at the boundary is the only place that
 * mistake is visible.
 */
function anchorMs(monthAnchorIso: string): number {
  const ms = Date.parse(monthAnchorIso);
  if (Number.isNaN(ms) || !/\d{2}:\d{2}/.test(monthAnchorIso)) {
    throw new Error(`month anchor must be an ISO instant with a time, got "${monthAnchorIso}"`);
  }
  return ms;
}

/** The anchor broken into local parts — the one place either entry point turns
 *  an instant into a wall-clock month. */
function anchorParts(monthAnchorIso: string, zone: TimeZone): ZonedParts {
  return zonedParts(anchorMs(monthAnchorIso), zone);
}

/** The date the visible grid starts on: the Sunday on or before the 1st of the
 *  anchor's LOCAL month. */
function gridStartKey(p: ZonedParts): string {
  const first = `${p.year}-${pad2(p.month)}-01`;
  const weekday = new Date(Date.UTC(p.year, p.month - 1, 1)).getUTCDay();
  return addDays(first, -weekday);
}

/**
 * How far either side of the current month the UI will page.
 *
 * Three years each way is generous for "when did we last run that?" and for a
 * booking made well ahead. Unbounded is how a stuck chevron walks the server
 * through a thousand months of Planning Center reads.
 */
export const MAX_MONTH_OFFSET = 36;

/**
 * The anchor instant for a month, `offset` months from the current one.
 *
 * Resolved through the APP time zone, never the host clock. "Which month is it"
 * is exactly the question a UTC box gets wrong after 19:00 in Chicago — on the
 * 31st it would answer with the next month, and every display in the building
 * would page forward for five hours.
 *
 * Midday, not midnight: the anchor only has to land inside the right month, and
 * midday is the furthest any offset can be from tipping into an adjacent day.
 *
 * @throws if `offset` is not an integer within {@link MAX_MONTH_OFFSET}.
 */
export function monthAnchor(offset: number, zone: TimeZone = appTimeZone(), nowMs = Date.now()): string {
  if (!Number.isInteger(offset) || Math.abs(offset) > MAX_MONTH_OFFSET) {
    throw new Error(`month offset must be a whole number within ${MAX_MONTH_OFFSET} of now, got ${offset}`);
  }
  const p = zonedParts(nowMs, zone);
  // Civil month arithmetic. Date.UTC normalises a month of -1 or 12 into the
  // right year, so no wrap-around case is written by hand here.
  const t = new Date(Date.UTC(p.year, p.month - 1 + offset, 1, 12));
  return t.toISOString();
}

/**
 * The offset, in months, from the current month to `key` ("YYYY-MM").
 *
 * The month a client asks for travels as a DATE, not an offset, so a page open
 * across midnight on the 31st cannot silently mean a different month than it did
 * when the operator clicked. This turns it back into an offset so it can be
 * range-checked against the same bound the UI pages within.
 *
 * @throws if `key` is not a real YYYY-MM, or is outside {@link MAX_MONTH_OFFSET}.
 */
export function monthOffsetOf(key: string, zone: TimeZone = appTimeZone(), nowMs = Date.now()): number {
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  if (!m) throw new Error(`month must be YYYY-MM, got "${key}"`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) throw new Error(`month must be 01-12, got "${key}"`);
  const now = zonedParts(nowMs, zone);
  const offset = (year - now.year) * 12 + (month - now.month);
  if (Math.abs(offset) > MAX_MONTH_OFFSET) {
    throw new Error(`month "${key}" is more than ${MAX_MONTH_OFFSET} months from now`);
  }
  return offset;
}

/** Use explicit instants for all 42 visible days to fill adjacent-month squares and avoid PCO interpreting dates in the org's zone. */
export function gridWindow(monthAnchorIso: string, zone: TimeZone): { fromIso: string; toIso: string } {
  const startKey = gridStartKey(anchorParts(monthAnchorIso, zone));
  const from = startOfZonedDay(startKey, zone);
  // One second before the next day begins, so the bound is inclusive of the last
  // visible square without claiming any part of the day after it.
  const to = startOfZonedDay(addDays(startKey, DAYS_IN_GRID), zone) - 1_000;
  return { fromIso: new Date(from).toISOString(), toIso: new Date(to).toISOString() };
}

/** All-day first, then by start instant, then by id so the order is stable
 *  across renders when two events start together. */
function compareEvents(a: CalendarEventDTO, b: CalendarEventDTO): number {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  const byStart = Date.parse(a.startsAt) - Date.parse(b.startsAt);
  return byStart !== 0 ? byStart : a.id.localeCompare(b.id);
}

/** A multi-day event lands on every visible square it touches. An event ending exactly at local midnight stops on the preceding square. */
export function buildGrid(
  events: readonly CalendarEventDTO[],
  monthAnchorIso: string,
  zone: TimeZone,
): CalendarGrid {
  const p = anchorParts(monthAnchorIso, zone);
  const monthPrefix = `${p.year}-${pad2(p.month)}`;
  const startKey = gridStartKey(p);

  const days: CalendarDay[] = [];
  const byKey = new Map<string, CalendarEventDTO[]>();
  for (let i = 0; i < DAYS_IN_GRID; i++) {
    const date = addDays(startKey, i);
    const list: CalendarEventDTO[] = [];
    byKey.set(date, list);
    days.push({ date, inMonth: date.startsWith(monthPrefix), events: list });
  }
  const firstKey = days[0].date;
  const lastKey = days[DAYS_IN_GRID - 1].date;

  let unplaceable = 0;
  for (const ev of [...events].sort(compareEvents)) {
    const startMs = Date.parse(ev.startsAt);
    const endMs = Date.parse(ev.endsAt);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      unplaceable++;
      continue;
    }
    const fromKey = zonedDateKey(startMs, zone);
    let toKey = zonedDateKey(Math.max(endMs, startMs), zone);
    if (endMs > startMs && endMs === startOfZonedDay(toKey, zone)) toKey = addDays(toKey, -1);

    // YYYY-MM-DD sorts lexicographically, so clipping to the grid is a compare.
    const firstVisible = fromKey < firstKey ? firstKey : fromKey;
    const lastVisible = toKey > lastKey ? lastKey : toKey;
    for (let key = firstVisible; key <= lastVisible; key = addDays(key, 1)) {
      byKey.get(key)!.push(ev); // every key in [firstKey, lastKey] is a square
    }
  }

  return { monthLabel: `${MONTH_NAMES[p.month - 1]} ${p.year}`, days, zone, unplaceable };
}
