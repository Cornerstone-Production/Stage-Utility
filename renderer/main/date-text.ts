// renderer/main/date-text.ts — the words the Date widget draws, and its choices.
//
// The inspector and Home's card menu read the same option lists, and both read a
// stored choice through `dateSetting`, so neither can tick a row the widget is not
// drawing.

import type { DateConfig } from "@main/types/views";
import { formatDate } from "../lib/clock-format";

type Option<T extends string> = { value: T; label: string };

export const DATE_LINES: readonly Option<NonNullable<DateConfig["lines"]>>[] = [
  { value: "two", label: "Two" },
  { value: "one", label: "One" },
];
export const DATE_WEEKDAYS: readonly Option<NonNullable<DateConfig["weekday"]>>[] = [
  { value: "long", label: "Sunday" },
  { value: "short", label: "Sun" },
  { value: "off", label: "Off" },
];
export const DATE_MONTHS: readonly Option<NonNullable<DateConfig["month"]>>[] = [
  { value: "long", label: "December" },
  { value: "short", label: "Dec" },
  { value: "numeric", label: "12" },
];

/** What a Date widget with no stored choice draws. */
export const DATE_DEFAULTS = { lines: "two", weekday: "long", month: "short" } as const;

/** A stored choice, or `fallback` for one that is missing or not a choice: a
 *  hand-edited layout must draw a date, and Intl throws on a word it does not know. */
export function dateSetting<T extends string>(options: readonly Option<T>[], stored: unknown, fallback: T): T {
  return options.find((o) => o.value === stored)?.value ?? fallback;
}

/**
 * Today at `now`, in the app's zone: the main line, and the weekday when it has a
 * line of its own. `numeric` when the main line is digits alone ("12/27"), which
 * the widget sets in the numerals' face.
 */
export function dateText(now: number, c: DateConfig): { above: string | null; value: string; numeric: boolean } {
  const day = dateSetting(DATE_WEEKDAYS, c.weekday, DATE_DEFAULTS.weekday);
  const month = dateSetting(DATE_MONTHS, c.month, DATE_DEFAULTS.month);
  const weekday = day === "off" ? undefined : day;
  const date = { month, day: "numeric", year: c.showYear ? "numeric" : undefined } as const;
  if (weekday && dateSetting(DATE_LINES, c.lines, DATE_DEFAULTS.lines) === "one") {
    return { above: null, value: formatDate(now, { weekday, ...date }), numeric: false };
  }
  return {
    above: weekday ? formatDate(now, { weekday }) : null,
    value: formatDate(now, date),
    numeric: month === "numeric",
  };
}
