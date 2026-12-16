// clamp.ts — hold a number inside a range.
//
// shure-base.ts and layout-geometry.ts re-export this.

/** `v`, held between `lo` and `hi`. With `lo > hi`, `lo` wins. */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** An inclusive range of numbers. */
export interface Range {
  readonly min: number;
  readonly max: number;
}

/** Is `n` in `range`, ends included? False for NaN. */
export function inRange(range: Range, n: number): boolean {
  return n >= range.min && n <= range.max;
}

/** `v` to one decimal place: stage plot geometry is kept to a tenth of a unit. */
export function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
