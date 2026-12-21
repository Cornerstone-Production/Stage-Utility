// json-read.ts — readers for JSON from a box or a feed we have proved nothing
// about: each returns the value in the shape asked for, or null.
// They differ on purpose where the sources do: see each one.

import { isRecord } from "./is-record.js";

/** The object, or null for an array, null or a scalar. */
export const asRecord = (v: unknown): Record<string, unknown> | null => (isRecord(v) ? v : null);

/** The object, or an empty one: for reading a field through a level that may be missing. */
export const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Any string, empty included. */
export const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A string with something in it. */
export const strFilled = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** A string with more than whitespace in it, returned as given. */
export const strNonBlank = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** A finite number; a numeric string is not one. */
export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A finite number, or a string that is wholly one (ESPN sends both): "14" is 14, "14abc" is nothing. */
export function numLoose(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  return typeof v === "string" && v.trim() !== "" ? num(Number(v)) : null;
}

/** A finite number, or a string that starts with one (Vea and the Spectera send both): "80%" is 80. */
export function numParsed(v: unknown): number | null {
  return num(v) ?? (typeof v === "string" ? num(Number.parseFloat(v)) : null);
}
