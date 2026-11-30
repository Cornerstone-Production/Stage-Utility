// The one clock format this app displays in.
//
// Deliberately the same shape as the server's app-timezone.ts: a module-level
// value, set once from the live state, read by whoever is formatting. Every
// clock in here is a pure helper called from a dozen render paths — fmtTime,
// fmtClock, fmtSvcTime, fmtSynced — and threading a setting through all of them
// would mean a parameter on every caller of every one.
//
// Changing it re-renders everything that matters anyway: the value arrives on
// StageState, so the surfaces that show a clock are already subscribed to the
// thing that changed.
//
// The ZONE is the same kind of value, held beside the hour cycle: a clock is drawn
// in the app's zone (see app-zone.ts: the operator's setting, else the server's
// host clock) unless the caller names another. A surface that wants the machine
// the page is open on says so by name, `viewerZone()`, so "the browser's zone" is
// something a call site chooses rather than something it falls into by leaving a
// field out. The settings page that previews a zone, a time built from local
// parts (`new Date(2000, 0, 1, h)`) and a time the operator's own session made
// (a relay's next retry) are the cases that choose it.
//
// This is DISPLAY only. The server's own wall-clock reasoning — which day a
// service files under, the update window, automation conditions — lives in
// app-timezone.ts and must not read this: 12h and 24h are the same instant.

import { hostTimeZone, isValidTimeZone, type TimeZone } from "@main/services/app-timezone";
import { appZoneOf } from "./app-zone";

export type HourCycle = "12h" | "24h";

/** What the app renders when nobody has chosen: 24h. Not every clock showed 24h
 *  before the setting existed: the Dashboard, the stage display, the SPL rundown,
 *  the ServiceCue header and the Updates hour picker showed 12h, and now follow
 *  this default (and the operator's choice) like the rest. */
export const DEFAULT_HOUR_CYCLE: HourCycle = "24h";

let cycle: HourCycle = DEFAULT_HOUR_CYCLE;

/** Set from StageState. Called from use-stage-state, which every surface —
 *  operator app and stage display alike — goes through. */
export function setDisplayHourCycle(next: HourCycle | null | undefined): void {
  cycle = next === "12h" || next === "24h" ? next : DEFAULT_HOUR_CYCLE;
}

export function displayHourCycle(): HourCycle {
  return cycle;
}

/** The zone the app draws in, until state arrives: the viewer's own, the only
 *  answer there is before the server has said. */
let zone: TimeZone | null = null;

/** Set from StageState next to the hour cycle, by the same two callers. */
export function setDisplayTimeZone(
  state: { timezone?: string | null; hostTimezone?: string | null } | null | undefined,
): void {
  const next = state ? appZoneOf(state) : null;
  // A zone the browser cannot resolve would throw from every clock on the page.
  zone = next && isValidTimeZone(next) ? next : null;
}

/** The zone a clock is drawn in when its caller names none: the app's. */
export function displayTimeZone(): TimeZone {
  return zone ?? hostTimeZone();
}

/** The zone of the machine this page is open on, for a reading that is about
 *  THIS session rather than about the venue. Named, so a call site that wants it
 *  says so. */
export function viewerZone(): TimeZone {
  return hostTimeZone();
}

export interface ClockOptions {
  /** Include seconds. */
  seconds?: boolean;
  /** IANA zone to render in. Omit (or null) for the app's zone; `viewerZone()`
   *  for the machine the page is open on. */
  timeZone?: string | null;
  /** Override the app setting. For a surface that carries its own choice — the
   *  clock object in a custom layout has had one since before this existed. */
  hourCycle?: HourCycle | null;
}

/** Intl options for a time of day, in the app's format. */
export function clockOptions(o: ClockOptions = {}): Intl.DateTimeFormatOptions {
  const h12 = (o.hourCycle ?? cycle) === "12h";
  return {
    // 2-digit in 24h so 09:05 does not jump to 9:05 and back as the hour rolls
    // over; numeric in 12h because "08:05 PM" is not how anyone writes it.
    hour: h12 ? "numeric" : "2-digit",
    minute: "2-digit",
    ...(o.seconds ? { second: "2-digit" as const } : {}),
    hour12: h12,
    timeZone: o.timeZone || displayTimeZone(),
  };
}

/**
 * The Intl parts for a time of day, or `null` for anything unparseable.
 *
 * THE ONE PLACE the guards live. Both public formatters below go through here,
 * so a null, a NaN date and an invalid `timeZone` from a saved layout are
 * handled identically by definition rather than by two copies staying in step —
 * which is what `head + seconds + tail === formatClock(…)` rests on.
 *
 * `toLocaleTimeString` is the obvious call and the wrong one. On Node 24 — what
 * `engines` pins and what CI runs — it emits U+0020 before the day period where
 * `formatToParts` emits U+202F, a narrow no-break space. So "8:45:30 PM" and
 * "8:45:30 PM" compared unequal, the split's own guard failed on CI, and it
 * passed on a newer Node where the two APIs happen to agree. Browsers agree
 * today too, which is exactly why this would have sat here unnoticed.
 *
 * Assembling a clock two ways gives it two answers. One way, then.
 */
function partsFor(
  when: number | string | Date | null | undefined,
  o: ClockOptions,
): Intl.DateTimeFormatPart[] | null {
  if (when === null || when === undefined) return null;
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(undefined, clockOptions(o)).formatToParts(d);
  } catch {
    // An invalid timeZone from a saved layout must not blank the panel it is on.
    // Not rethrown because there IS a correct answer without it: the app's own
    // zone, the reading every other clock on the page shows.
    return new Intl.DateTimeFormat(undefined, clockOptions({ ...o, timeZone: null })).formatToParts(d);
  }
}

const joinParts = (ps: readonly Intl.DateTimeFormatPart[]) => ps.map((p) => p.value).join("");

/**
 * A time of day split so the SECONDS can be hidden without reformatting.
 *
 * The context bar's fit ladder gives up the seconds before it gives up anything
 * else, and it has to do that without changing the rest of the reading. Formatting
 * twice — once with seconds, once without — and swapping the strings would put
 * both in the DOM, so a screen reader would read the time twice; and it is 22px
 * of duplicate node either way.
 *
 * Cutting the string by hand is wrong in 12h, where the day period follows the
 * seconds: "3:20:55 PM" is not "3:20:55" plus a suffix. So the parts come from
 * Intl itself and the seconds are lifted out with the separator that introduces
 * them, leaving `head` and `tail` to be rendered either side.
 *
 * `head + seconds + tail` is exactly `formatClock(when, { seconds: true })`.
 */
export function clockParts(
  when: number | string | Date | null | undefined,
  o: ClockOptions = {},
): { head: string; seconds: string; tail: string } {
  const parts = partsFor(when, { ...o, seconds: true });
  if (!parts) return { head: "", seconds: "", tail: "" };

  const at = parts.findIndex((p) => p.type === "second");
  // No second part at all should not happen with `second` requested, but a locale
  // that ignored it would otherwise silently lose the whole reading here.
  if (at === -1) return { head: joinParts(parts), seconds: "", tail: "" };
  // The literal that introduces the seconds goes WITH them. Left behind it is a
  // trailing colon on a clock that has stopped showing seconds.
  const from = at > 0 && parts[at - 1]!.type === "literal" ? at - 1 : at;
  return {
    head: joinParts(parts.slice(0, from)),
    seconds: joinParts(parts.slice(from, at + 1)),
    tail: joinParts(parts.slice(at + 1)),
  };
}

/**
 * A time of day, in the app's format.
 *
 * Returns "" for anything unparseable rather than "Invalid Date" — these render
 * into table cells and status lines where a blank reads as "not known yet",
 * which is what it means.
 */
export function formatClock(when: number | string | Date | null | undefined, o: ClockOptions = {}): string {
  // ONE path, shared with clockParts: both join the SAME parts, so a split can
  // never disagree with the whole it came from. See partsFor.
  const parts = partsFor(when, o);
  return parts ? joinParts(parts) : "";
}

/** The all-numeric date ("11/29/2026"), in the browser language's order. */
export const NUMERIC_DATE = { year: "numeric", month: "numeric", day: "numeric" } as const;

/**
 * A calendar date, in the same zone and with the same fallbacks as the clock
 * beside it: a date and a time written side by side (`Sun, Sep 27 · 11:34 AM`)
 * must come from one zone, or an evening time sits under the next morning's date.
 * Word order and month names are the browser language's.
 *
 * Returns "" for anything unparseable, like formatClock.
 */
export function formatDate(
  when: number | string | Date | null | undefined,
  fields: Pick<Intl.DateTimeFormatOptions, "weekday" | "month" | "day" | "year">,
  o: Pick<ClockOptions, "timeZone"> = {},
): string {
  if (when === null || when === undefined) return "";
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(undefined, { ...fields, timeZone: o.timeZone || displayTimeZone() }).format(d);
  } catch {
    return new Intl.DateTimeFormat(undefined, { ...fields, timeZone: displayTimeZone() }).format(d);
  }
}

/**
 * A full stamp ("11/29/2026, 4:05:22 PM"): the date and the clock in one zone,
 * and the clock in the APP's hour cycle. `toLocaleString()` answers the browser's
 * hour cycle, so a 24-hour install showed "4:05:22 PM" in Advanced.
 */
export function formatDateTime(when: number | string | Date | null | undefined, o: ClockOptions = {}): string {
  const time = formatClock(when, { seconds: true, ...o });
  if (!time) return "";
  return `${formatDate(when, NUMERIC_DATE, o)}, ${time}`;
}
