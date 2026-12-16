// app-timezone.ts — the one wall-clock zone this app reasons in.
//
// Every local date/hour decision goes through here, never the host clock
// (servers run UTC). The zone is the operator's configured one, else the host's;
// an invalid zone falls back to the host.

/** An IANA zone name (e.g. "America/Chicago"). */
export type TimeZone = string;

/** The zone of the clock this code runs on. On the server that is the server's
 *  clock; in a browser it is the BROWSER's, never the server's. A page wanting
 *  the server's clock reads `state.hostTimezone` (see renderer/lib/app-zone.ts). */
export function hostTimeZone(): TimeZone {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

let configured: TimeZone | null = null;

/** Set from settings. Anything invalid (or empty) means "follow the host". */
export function setAppTimeZone(tz: string | null | undefined): void {
  const before = appTimeZone();
  configured = tz && isValidTimeZone(tz) ? tz : null;
  if (appTimeZone() !== before) for (const listener of zoneListeners) listener();
}

const zoneListeners: (() => void)[] = [];

/** Called whenever the zone every local-time decision is made in actually changes,
 *  by whichever path set it (a save, a restore, a load). */
export function onAppTimeZoneChange(listener: () => void): void {
  zoneListeners.push(listener);
}

/** The zone every local-time decision in the app is made in. */
export function appTimeZone(): TimeZone {
  return configured ?? hostTimeZone();
}

/** True when the app is following the host clock rather than an explicit setting. */
export function isFollowingHostTimeZone(): boolean {
  return configured === null;
}

export interface ZonedParts {
  year: number;
  /** 1-12, not the 0-based month `Date` uses. */
  month: number;
  day: number;
  /** 0 = Sunday, matching `Date.prototype.getDay`. */
  weekday: number;
  /** 0-23. */
  hour: number;
  minute: number;
}

// Intl.DateTimeFormat construction is not cheap and these run on every live tick.
const formatters = new Map<TimeZone, Intl.DateTimeFormat>();

function formatter(tz: TimeZone): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      // h23 so midnight is hour 0. The default hour12 cycle renders it as 24,
      // which silently breaks any `hour === 0` comparison.
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Break an instant into wall-clock parts in `tz`. */
export function zonedParts(ms: number, tz: TimeZone = appTimeZone()): ZonedParts {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = formatter(tz).formatToParts(new Date(ms));
  } catch {
    parts = formatter(hostTimeZone()).formatToParts(new Date(ms));
  }
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    return p ? Number(p.value) : 0;
  };
  const year = get("year");
  const month = get("month");
  const day = get("day");
  // Derive the weekday from the zoned Y/M/D rather than parsing a localized
  // weekday name — no locale or abbreviation to get wrong.
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, weekday, hour: get("hour"), minute: get("minute") };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** The calendar date at `ms` in `tz`, as "YYYY-MM-DD". */
export function zonedDateKey(ms: number, tz: TimeZone = appTimeZone()): string {
  const p = zonedParts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/**
 * The civil date `n` days after `dateKey` ("YYYY-MM-DD"), or before it for a
 * negative `n`. No zone is involved: "the day after the 14th" is the 15th
 * everywhere, whatever the clocks did in between. This is what "seven days back"
 * means for a day boundary; `instant - 7 * 24h` is an hour out across a clock
 * change, and the hour is the one a midnight plan sits in.
 *
 * @throws if `dateKey` is not a bare YYYY-MM-DD.
 */
export function addDays(dateKey: string, n: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) throw new Error(`addDays expects a YYYY-MM-DD date, got "${dateKey}"`);
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Minutes since midnight at `ms` in `tz`. */
export function zonedMinuteOfDay(ms: number, tz: TimeZone = appTimeZone()): number {
  const p = zonedParts(ms, tz);
  return p.hour * 60 + p.minute;
}

/** The zone's offset from UTC at `ms`, in milliseconds (east of UTC is positive). */
function zoneOffsetMs(ms: number, tz: TimeZone): number {
  const p = zonedParts(ms, tz);
  // zonedParts resolves to the minute, so compare against a minute-truncated
  // instant or every offset comes out seconds wrong.
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60_000) * 60_000;
}

/**
 * The two instants a wall-clock reading in `tz` can mean, earlier first.
 *
 * `wall` is the reading written as if it were UTC (`Date.UTC(y, m, d, h, mi)`).
 * Exactly two candidates, because there are exactly two offsets in play: the one
 * in force at the naive guess, and the one in force where that guess lands. They
 * are equal on all but two days a year. Which of them the caller wants — and
 * what to do when neither reads back as the wall time asked for — is the caller's
 * decision, so this answers both and decides nothing.
 */
function wallCandidates(wall: number, tz: TimeZone): [number, number] {
  const naive = wall - zoneOffsetMs(wall, tz);
  const corrected = wall - zoneOffsetMs(naive, tz);
  return [Math.min(naive, corrected), Math.max(naive, corrected)];
}

/**
 * The instant a clock in `tz` reads `hour:minute:second` on `dateKey`.
 *
 * On a fall-back date the reading happens twice, and this is the first. On a
 * spring-forward date a reading inside the skipped hour never happens at all, and
 * this is the same reading moved past the gap: 02:30 becomes 03:30, where a
 * clock nobody had moved forward would have been.
 *
 * @throws if `dateKey` is not a bare YYYY-MM-DD.
 */
export function zonedWallTime(
  dateKey: string,
  hour: number,
  minute: number,
  second = 0,
  tz: TimeZone = appTimeZone(),
): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) throw new Error(`zonedWallTime expects a YYYY-MM-DD date, got "${dateKey}"`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, minute, second);
  // The offsets a day either side, as well as wallCandidates' two: east of UTC
  // both of those can land after a fall-back change and agree on the SECOND
  // reading (02:30 in Berlin on 25 Oct), and the first would never be tried.
  const DAY = 86_400_000;
  const candidates = [
    ...new Set([...wallCandidates(wall, tz), wall - zoneOffsetMs(wall - DAY, tz), wall - zoneOffsetMs(wall + DAY, tz)]),
  ].sort((a, b) => a - b);
  const reads = (ms: number) => {
    const p = zonedParts(ms, tz);
    return zonedDateKey(ms, tz) === dateKey && p.hour === hour && p.minute === minute;
  };
  return candidates.find(reads) ?? candidates[candidates.length - 1]!;
}

/**
 * The instant a clock in `tz` reads the same time `n` civil days after `ms`.
 *
 * "A week from now" across a clock change is 167 or 169 hours, not 168: a span of
 * civil days ends where the clock says it does. A time that falls in a fall-back
 * hour on the day it lands is its first reading, as zonedWallTime says.
 */
export function addZonedDays(ms: number, n: number, tz: TimeZone = appTimeZone()): number {
  const p = zonedParts(ms, tz);
  // zonedParts reads to the minute. Every zone's offset is whole minutes, so the
  // rest of the minute carries over as it is.
  return zonedWallTime(addDays(zonedDateKey(ms, tz), n), p.hour, p.minute, 0, tz) + (ms % 60_000);
}

/**
 * The instant nearest `anchorMs` at which a clock in `tz` reads
 * `hour:minute:second`.
 *
 * What a bare time field means when it edits an instant that already exists: a
 * correction to a stamp, which is close to the stamp it corrects. Resolving it
 * onto a fixed date instead is how an evening service's times came back a day
 * out, from a browser whose calendar had already rolled past the app zone's, and
 * how an item that ran after midnight was put on the evening before. Looking one
 * day either side of the anchor's own date is enough: no two readings of the same
 * time are further than a day apart, so the nearest one is always among the three.
 */
export function zonedTimeNear(
  anchorMs: number,
  hour: number,
  minute: number,
  second = 0,
  tz: TimeZone = appTimeZone(),
): number {
  let best = Number.NaN;
  const key = zonedDateKey(anchorMs, tz);
  for (const shift of [-1, 0, 1]) {
    const at = zonedWallTime(addDays(key, shift), hour, minute, second, tz);
    if (Number.isNaN(best) || Math.abs(at - anchorMs) < Math.abs(best - anchorMs)) best = at;
  }
  return best;
}

/**
 * The instant local midnight begins on `dateKey` ("YYYY-MM-DD") in `tz`: the
 * inverse of {@link zonedDateKey}, which needs the zone's offset AT THAT DATE.
 * Zones that SKIP midnight on spring-forward (Santiago, Beirut) begin the day
 * when the clocks jumped.
 *
 * @throws if `dateKey` is not a bare YYYY-MM-DD (an instant would place the day an offset away).
 */
export function startOfZonedDay(dateKey: string, tz: TimeZone = appTimeZone()): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) throw new Error(`startOfZonedDay expects a YYYY-MM-DD date, got "${dateKey}"`);
  const [earlier, later] = wallCandidates(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])), tz);

  // The earliest instant that reads as this date: the first 00:00 on a fall-back date.
  if (zonedDateKey(earlier, tz) === dateKey) return earlier;
  if (zonedDateKey(later, tz) === dateKey) return later;
  // Neither reads as this date: the zone skips midnight, so `later` starts the day.
  return later;
}

/** HH:MM:SS in `tz` (h23, so midnight is 00), for a log line an operator matches to their own clock. */
export function clockOf(ms: number, tz: TimeZone = appTimeZone()): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(ms));
  } catch {
    // An unusable zone must not cost the log line it was decorating.
    return `${new Date(ms).toISOString().slice(11, 19)} UTC`;
  }
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Days since the epoch of the calendar date `ms` falls on in `tz`. */
function zonedDayNumber(ms: number, tz: TimeZone): number {
  const p = zonedParts(ms, tz);
  return Math.round(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000);
}

/** The weekday `ms` falls on in `tz`: "Sunday". */
export function weekdayOf(ms: number, tz: TimeZone = appTimeZone()): string {
  return WEEKDAY_NAMES[zonedParts(ms, tz).weekday];
}

/**
 * The day `ms` falls on, for a clock time that needs one beside it: null when it
 * is the same calendar day as `nowMs` in `tz`; the weekday within the next six
 * days ("Sunday"); the weekday and the date otherwise ("Sunday 6 Dec"), where a
 * weekday alone would name the wrong week. English, fixed: no locale to vary.
 */
export function dayUnlessToday(ms: number, nowMs: number, tz: TimeZone = appTimeZone()): string | null {
  const ahead = zonedDayNumber(ms, tz) - zonedDayNumber(nowMs, tz);
  if (ahead === 0) return null;
  const p = zonedParts(ms, tz);
  const weekday = weekdayOf(ms, tz);
  return ahead > 0 && ahead < 7 ? weekday : `${weekday} ${p.day} ${MONTH_NAMES[p.month - 1]}`;
}

/** "13:15" in the app's zone, or "13:15 Sunday" when that is not today: a time an
 *  operator reads against their own clock and their own calendar. */
export function clockWithDayOf(ms: number, nowMs: number = Date.now(), tz: TimeZone = appTimeZone()): string {
  const day = dayUnlessToday(ms, nowMs, tz);
  return `${clockOf(ms, tz).slice(0, 5)}${day ? ` ${day}` : ""}`;
}
